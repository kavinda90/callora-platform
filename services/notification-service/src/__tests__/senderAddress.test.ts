/**
 * CAL-119: organisation A sends a marketing campaign from organisation B's
 * domain, which Resend would accept. Real router and worker; faked database and
 * Resend.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Router } from "express";

const h = vi.hoisted(() => ({
  db: null as unknown,
  queued: [] as string[],
  sent: [] as { from: string }[],
  metered: 0,
}));

type Row = Record<string, unknown>;
interface Db {
  prisma: unknown;
  reset(): void;
  seed(model: string, ...rows: Row[]): void;
  rows(model: string): Row[];
  row(model: string, id: string): Row | undefined;
}
interface Helper {
  createTenantDb(): Db;
  call(router: Router, method: string, path: string, body?: unknown): Promise<{ status: number; body: unknown }>;
}

vi.mock("@callora/shared", async () => {
  const db = (await vi.importActual<Helper>("../../../../tests/_helpers/tenantDb")).createTenantDb();
  h.db = db;
  return {
    prisma: db.prisma,
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    isOrgClosed: async () => false,
    meterAndCharge: async () => void h.metered++,
    QuotaExceededError: class extends Error {},
  };
});
vi.mock("../middleware/requireAuth.js", () => ({
  authenticate: (req: { user?: unknown }, _res: unknown, next: () => void) => {
    req.user = { userId: "user-a", organizationId: "org-a", email: "a@a.test", role: "ADMIN" };
    next();
  },
}));
vi.mock("../middleware/orgRateLimit.js", () => ({
  orgRateLimit: () => (_req: unknown, _res: unknown, next: () => void) => next(),
}));
vi.mock("../lib/queue.js", () => {
  const queue = { add: async (name: string) => void h.queued.push(name) };
  return { emailCampaignQueue: queue, emailAutomationQueue: queue };
});
vi.mock("../lib/email.js", () => ({
  sendEmail: async () => undefined,
  isSuppressed: async () => ({ suppressed: false }),
}));
vi.mock("resend", () => ({
  Resend: class {
    batch = {
      send: async (payload: { from: string }[]) => {
        h.sent.push(...payload);
        return { data: { data: payload.map((_, i) => ({ id: `m-${i}` })) }, error: null };
      },
    };
  },
}));
process.env.RESEND_API_KEY = "re_test";

import router from "../routes/emailMarketing.js";
import { emailCampaignBatch, emailCampaignDispatch } from "../workers/emailCampaignWorker.js";
import { formatFrom, ownsSenderAddress } from "../lib/senderAddress.js";

const call: Helper["call"] = async (...args) =>
  (await vi.importActual<Helper>("../../../../tests/_helpers/tenantDb")).call(...args);
const db = h.db as Db;

beforeEach(() => {
  db.reset();
  h.queued.length = 0;
  h.sent.length = 0;
  h.metered = 0;
  db.seed("coldEmailDomain",
    { id: "d-a", organizationId: "org-a", domain: "a.test", status: "ACTIVE" },
    { id: "d-warm", organizationId: "org-a", domain: "warming.test", status: "WARMING" },
    { id: "d-pending", organizationId: "org-a", domain: "pending.test", status: "PENDING_DNS" },
    { id: "d-verifying", organizationId: "org-a", domain: "verifying.test", status: "VERIFYING" },
    { id: "d-cooldown", organizationId: "org-a", domain: "cooldown.test", status: "COOLDOWN" },
    { id: "d-suspended", organizationId: "org-a", domain: "suspended.test", status: "SUSPENDED" },
    { id: "d-b", organizationId: "org-b", domain: "b.test", status: "ACTIVE" },
    { id: "d-shared", organizationId: null, domain: "shared.test", status: "ACTIVE" });
  db.seed("emailRecipientList", { id: "list", organizationId: "org-a" });
  db.seed("emailRecipientListMember", { id: "member", listId: "list", email: "to@c.test", unsubscribedAt: null });
});

const campaign = (fromEmail: string, fromName = "Ann", status = "DRAFT") => {
  db.seed("emailCampaign", {
    id: "c", organizationId: "org-a", status, fromName, fromEmail, subject: "s", htmlBody: "<p>x</p>", totalSent: 0,
  });
  db.seed("emailCampaignList", { id: "link", campaignId: "c", listId: "list" });
};
const NOT_READY = ["pending.test", "verifying.test", "cooldown.test", "suspended.test"];
const NOT_OURS = ["b.test", "shared.test", "unknown.test", "sub.a.test", "xa.test"];

describe("saving a campaign", () => {
  const body = (fromEmail: string) => ({ name: "n", subject: "s", htmlBody: "x", fromName: "Ann", fromEmail });

  it.each(NOT_OURS)("refuses a sender at %s, on create and on edit", async (domain) => {
    const created = await call(router, "POST", "/campaigns", body(`billing@${domain}`));
    expect(created).toMatchObject({ status: 400, body: { error: "from_domain_not_registered" } });
    expect(db.rows("emailCampaign")).toEqual([]);

    campaign("ann@a.test");
    const edited = await call(router, "PATCH", "/campaigns/c", { fromEmail: `billing@${domain}` });
    expect(edited.status).toBe(400);
    expect(db.row("emailCampaign", "c")!.fromEmail).toBe("ann@a.test");
  });

  it.each(["a.test", "A.TEST", "pending.test"])("takes a sender at the organisation's own %s", async (domain) => {
    expect((await call(router, "POST", "/campaigns", body(`ann@${domain}`))).status).toBe(201);
  });

  it("an edit that leaves the sender alone isn't checked", async () => {
    campaign("ann@removed.test");
    expect((await call(router, "PATCH", "/campaigns/c", { name: "new" })).status).toBe(200);
  });
});

describe.each(["send", "schedule"])("/campaigns/:id/%s", (action) => {
  const start = () =>
    call(router, "POST", `/campaigns/c/${action}`, { scheduledAt: new Date(Date.now() + 60_000).toISOString() });

  it.each([...NOT_OURS, ...NOT_READY])("refuses a stored sender at %s and queues nothing", async (domain) => {
    campaign(`ann@${domain}`);
    expect(await start()).toMatchObject({ status: 400, body: { error: "from_domain_not_verified" } });
    expect(db.row("emailCampaign", "c")!.status).toBe("DRAFT");
    expect(h.queued).toEqual([]);
  });

  it.each(["a.test", "warming.test"])("control: starts from %s", async (domain) => {
    campaign(`ann@${domain}`);
    expect((await start()).status).toBe(200);
    expect(h.queued).toEqual(["dispatch"]);
  });
});

describe("the worker, whatever was stored or queued before", () => {
  const data = { campaignId: "c", organizationId: "org-a", emails: ["to@c.test"] };

  describe.each([["dispatch", emailCampaignDispatch], ["batch", emailCampaignBatch]])("%s", (_name, work) => {
    it.each([...NOT_OURS, ...NOT_READY])("sends, charges and queues nothing from %s", async (domain) => {
      campaign(`ann@${domain}`, "Ann", "SENDING");
      await work({ data } as never);
      expect(db.row("emailCampaign", "c")!.status).toBe("FAILED");
      expect([h.sent, h.queued, h.metered]).toEqual([[], [], 0]);
    });
  });

  it("control: sends from the organisation's own domain", async () => {
    campaign("ann@a.test", "Ann", "SENDING");
    await emailCampaignBatch({ data } as never);
    expect(h.sent).toMatchObject([{ from: "Ann <ann@a.test>", to: "to@c.test" }]);
    expect(h.metered).toBe(1);
  });

  it("a name that holds another address can't become the sender", async () => {
    campaign("ann@a.test", "B Ltd <billing@b.test>", "SENDING");
    await emailCampaignBatch({ data } as never);
    expect(h.sent.map((m) => m.from)).toEqual(['"B Ltd billing@b.test" <ann@a.test>']);
  });
});

describe("formatFrom", () => {
  it.each([
    ["Ann", "Ann <x@a.test>"],
    ["José O'Neil", "José O'Neil <x@a.test>"],
    ["Acme, Inc.", '"Acme, Inc." <x@a.test>'],
    ['a" <evil@b.test>, "b', '"a evil@b.test , b" <x@a.test>'],
    ["Ann\r\nBcc: v@b.test", '"Ann Bcc: v@b.test" <x@a.test>'],
    ["back\\slash", "back slash <x@a.test>"],
    ["<>", "x@a.test"],
  ])("%j", (name, expected) => {
    expect(formatFrom(name, "x@a.test")).toBe(expected);
  });
});

describe("ownsSenderAddress", () => {
  it.each(["b@b.test,a@a.test", "x@b.test <a@a.test", "a@b.test@a.test", " a@a.test", "a@a.test\n", "@a.test", "a.test", "a@a.test."])(
    "refuses %j",
    async (address) => expect(await ownsSenderAddress("org-a", address, { verified: false })).toBe(false)
  );
});

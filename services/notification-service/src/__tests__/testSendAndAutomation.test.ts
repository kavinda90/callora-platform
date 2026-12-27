/**
 * CAL-054 — a campaign test send goes only to the organisation's own users, after
 * every check. Automation sends are in emailAutomation.test.ts.
 *
 * Real route, real shared quota code on a fake database. SMTP, billing and the
 * queues are fakes.
 */
import { describe, it, expect, vi, beforeAll, beforeEach, afterAll } from "vitest";
import express from "express";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { prisma } from "@callora/shared";
import marketingRouter from "../routes/emailMarketing.js";

const h = vi.hoisted(() => {
  process.env.SMTP_HOST = "smtp.test";
  process.env.BILLING_SERVICE_URL = "http://billing.test";
  return {
    smtp: vi.fn(async (_mail: unknown) => ({ messageId: "smtp-1" })),
    queueAdd: vi.fn(async (..._a: unknown[]) => undefined),
    noSmtp: false,
    /** Only the test about the rate limit switches it on. */
    limits: false,
  };
});

vi.mock("../../../../shared/src/prisma/index", async () => ({
  default: (await vi.importActual<any>("../../../../tests/_helpers/fake-org-db")).fakeOrgDb(),
}));
vi.mock("@callora/shared", async () => {
  const quota = await vi.importActual<any>("../../../../shared/src/quota/index");
  return {
    ...(await vi.importActual<object>("@callora/shared")),
    prisma: (await vi.importActual<any>("../../../../tests/_helpers/fake-org-db")).fakeOrgDb(),
    isOrgClosed: quota.isOrgClosed,
    isOrgBlocked: quota.isOrgBlocked,
    findBlockedOrgs: quota.findBlockedOrgs,
    meterAndCharge: quota.meterAndCharge,
    QuotaExceededError: quota.QuotaExceededError,
  };
});
// The transporter is kept once made, so a missing SMTP_HOST is faked here.
vi.mock("../lib/email.js", async () => {
  const actual = await vi.importActual<typeof import("../lib/email.js")>("../lib/email.js");
  return {
    ...actual,
    sendEmail: async (args: Parameters<typeof actual.sendEmail>[0]) => (h.noSmtp ? false : actual.sendEmail(args)),
  };
});
vi.mock("../middleware/orgRateLimit.js", async (original) => {
  const real = await original<typeof import("../middleware/orgRateLimit.js")>();
  return {
    orgRateLimit: (opts: Parameters<typeof real.orgRateLimit>[0]) => {
      const limiter = real.orgRateLimit(opts);
      return (req: any, res: any, next: () => void) => (h.limits ? limiter(req, res, next) : next());
    },
  };
});
vi.mock("nodemailer", () => ({ default: { createTransport: () => ({ sendMail: h.smtp }) } }));
vi.mock("../config.js", () => ({ getServiceSecret: async (name: string) => (name.startsWith("SMTP_") ? process.env[name] ?? "" : "dummy") }));
vi.mock("../middleware/requireAuth.js", () => ({
  authenticate: (req: any, _res: unknown, next: () => void) => {
    req.user = { userId: "u", organizationId: req.headers["x-org"], email: "u@u.test", role: "ADMIN" };
    next();
  },
}));
vi.mock("../lib/queue.js", () => {
  const queue = { add: h.queueAdd };
  return {
    redisConnection: {},
    coldReplyQueue: queue,
    coldSendQueue: queue,
    emailCampaignQueue: queue,
    emailAutomationQueue: queue,
    coldSequenceTickQueue: queue,
    coldWarmupQueue: queue,
    outreachTickQueue: queue,
  };
});

// The shape of tests/_helpers/fake-org-db.ts; importing its type would leave tsc's rootDir.
type Row = Record<string, any>;
interface FakeDb {
  writes: string[];
  reset(): void;
  seed(model: string, ...rows: Row[]): void;
  rows(model: string): Row[];
  row(model: string, id: string): Row | undefined;
  failOnce(model: string, op: string): void;
  after(model: string, op: string, fn: () => void): void;
}
const db = prisma as unknown as FakeDb;

const realFetch = globalThis.fetch;
const capChecks: Row[] = [];
const given: Row[] = [];
let capAnswer: () => Response | Promise<Response>;
vi.stubGlobal("fetch", async (input: any, init?: any) => {
  const url = String(input);
  if (url === "http://billing.test/internal/spend-cap/check") {
    capChecks.push(JSON.parse(init.body));
    return capAnswer();
  }
  if (url === "http://billing.test/internal/spend-cap/release") {
    given.push(JSON.parse(init.body));
    return new Response("{}", { status: 200 });
  }
  return realFetch(input, init);
});

let server: Server;
let base = "";
const printed: unknown[] = [];

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use("/marketing", marketingRouter);
  server = app.listen(0, "127.0.0.1");
  await new Promise<void>((r) => server.once("listening", () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  for (const m of ["log", "warn", "error", "info"] as const) {
    vi.spyOn(console, m).mockImplementation((...args: unknown[]) => void printed.push(...args));
  }
});
afterAll(() => {
  server.closeAllConnections();
  server.close();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

beforeEach(() => {
  db.reset();
  capChecks.length = 0;
  given.length = 0;
  printed.length = 0;
  capAnswer = () => new Response("{}", { status: 200 });
  h.smtp.mockReset().mockResolvedValue({ messageId: "smtp-1" });
  h.queueAdd.mockClear();
  h.noSmtp = false;
  h.limits = false;
});

const OWNER = "Owner.Person@A-team.test";
const OTHERS = "boss@b-team.test";
const PROSPECT = "lead@prospect.test";

function seedOrg(org: string, { status = "ACTIVE", maxEmails = null as number | null, deleted = false } = {}) {
  db.seed("plan", { id: `plan-${org}`, maxEmailsPerMonth: maxEmails });
  db.seed("organization", { id: org, status, gdprDeletedAt: deleted ? new Date() : null });
  db.seed("subscription", { id: `sub-${org}`, organizationId: org, planId: `plan-${org}` });
}
const suppress = (email: string, organizationId: string | null) =>
  db.seed("emailSuppression", { id: `s-${organizationId}`, email, organizationId, reason: "UNSUBSCRIBED" });
const used = () => db.rows("usageRecord").reduce((sum, r) => sum + r.emailsSent, 0);
const logs = () => db.rows("emailLog").map((r) => [r.organizationId, r.recipient, r.status]);
const mailed = () => h.smtp.mock.calls.map((c) => (c[0] as { to: string }).to);
const printedText = () => printed.map((v) => (v instanceof Error ? v.message : JSON.stringify(v))).join(" ");

// ---------------------------------------------------------------------------
// Test sends
// ---------------------------------------------------------------------------
function seedTestSend(options?: Parameters<typeof seedOrg>[1]) {
  seedOrg("a", options);
  seedOrg("b");
  db.seed("user", { id: "ua", organizationId: "a", email: OWNER, emailVerified: true }, { id: "ub", organizationId: "b", email: OTHERS, emailVerified: true });
  db.seed("emailCampaign", { id: "ec-a", organizationId: "a", subject: "News", htmlBody: "<p>News</p>" });
}

async function testSend(testRecipient: unknown = OWNER.toLowerCase(), campaign = "ec-a", text: Row = {}) {
  const res = await realFetch(`${base}/marketing/campaigns/${campaign}/test-send`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-org": "a" },
    body: JSON.stringify({ testRecipient, ...text }),
  });
  return { status: res.status, body: (await res.json()) as Row };
}

const refusal = (status: number, error: string) => ({ status, body: { error, message: expect.any(String) } });
function nothingSent() {
  expect(mailed()).toEqual([]);
  expect(used()).toBe(0);
}

describe("test send", () => {
  it("with the text on the page: that text is sent, the campaign stays as it is (CAL-241)", async () => {
    seedTestSend();
    expect((await testSend(undefined, undefined, { subject: "Draft", htmlBody: "<p>Draft</p>" })).status).toBe(200);
    expect(h.smtp.mock.calls[0][0]).toMatchObject({ to: OWNER, subject: "[TEST] Draft", html: "<p>Draft</p>" });
    expect(db.row("emailCampaign", "ec-a")).toMatchObject({ subject: "News", htmlBody: "<p>News</p>" });
  });

  it.each([OWNER, OWNER.toLowerCase(), OWNER.toUpperCase()])(
    "to the team member typed as %s: sent to the stored address, one unit, one SENT row",
    async (typed) => {
      seedTestSend();

      expect(await testSend(typed)).toEqual({ status: 200, body: { ok: true } });

      expect(mailed()).toEqual([OWNER]);
      expect((h.smtp.mock.calls[0][0] as { subject: string }).subject).toBe("[TEST] News");
      expect(used()).toBe(1);
      expect(logs()).toEqual([["a", OWNER, "SENT"]]);
      expect(capChecks).toEqual([{ orgId: "a", costCents: 1 }]);
      expect(db.rows("auditLog").map((r) => r.action)).toEqual(["EMAIL_CAMPAIGN_TEST_SEND"]);
      expect(printedText().toLowerCase()).not.toContain(OWNER.toLowerCase());
    },
  );

  it.each([PROSPECT, OTHERS, "ownerxperson@a-team.test", "owner_person@a-team.test"])(
    "%s is not on the team: refused, nothing sent, counted or reserved",
    async (typed) => {
      seedTestSend();

      expect(await testSend(typed)).toEqual(refusal(400, "recipient_not_in_organization"));

      nothingSent();
      expect(capChecks).toEqual([]);
      expect(logs()).toEqual([]);
    },
  );

  it.each([
    ["refused by the mail server", () => h.smtp.mockRejectedValueOnce(Object.assign(new Error("no"), { responseCode: 550, command: "RCPT TO" })), 1],
    ["no connection to it", () => h.smtp.mockRejectedValueOnce(Object.assign(new Error("no"), { syscall: "connect" })), 1],
    ["no mail server is set up", () => void (h.noSmtp = true), 1],
    ["perhaps sent", () => h.smtp.mockRejectedValueOnce(new Error("connection lost")), 0],
    ["sent", () => undefined, 0],
  ])("the reservation when %s: given back %#", async (_what, arrange, times) => {
    seedTestSend();
    arrange();
    await testSend();
    expect(given).toHaveLength(times);
    for (const g of given) expect(g).toMatchObject({ orgId: "a", costCents: 1 });
  });

  it("the reservation is given back when the allowance is used up", async () => {
    seedTestSend({ maxEmails: 0 });
    expect(await testSend()).toMatchObject({ body: { error: "email_quota_exceeded" } });
    expect(given).toHaveLength(1);
  });

  it("a team member who never confirmed the address: refused", async () => {
    seedTestSend();
    db.seed("user", { id: "uc", organizationId: "a", email: PROSPECT, emailVerified: false });
    expect(await testSend(PROSPECT)).toEqual(refusal(400, "recipient_not_in_organization"));
    nothingSent();
  });

  it("ten a minute for one organisation", async () => {
    h.limits = true;
    seedTestSend();
    for (let i = 0; i < 10; i++) expect((await testSend()).status).toBe(200);
    expect(await testSend()).toMatchObject({ status: 429, body: { message: expect.stringMatching(/in a minute/) } });
    expect(mailed()).toHaveLength(10);
  });

  it.each([undefined, 7, "not-an-address"])("%j is not an address", async (typed) => {
    seedTestSend();
    expect(await testSend(typed === undefined ? null : typed)).toEqual(refusal(400, "invalid_address"));
    nothingSent();
  });

  it("another organisation's campaign is not found", async () => {
    seedTestSend();
    db.seed("emailCampaign", { id: "ec-b", organizationId: "b", subject: "B", htmlBody: "<p>B</p>" });

    expect(await testSend(OWNER, "ec-b")).toEqual(refusal(404, "not_found"));

    nothingSent();
  });

  it.each(["a", null])("suppressed for %s: refused and logged as SUPPRESSED", async (org) => {
    seedTestSend();
    suppress(OWNER.toLowerCase(), org);

    expect(await testSend(OWNER.toUpperCase())).toEqual(refusal(409, "recipient_suppressed"));

    nothingSent();
    expect(capChecks).toEqual([]);
    expect(logs()).toEqual([["a", OWNER, "SUPPRESSED"]]);
  });

  it("another organisation's suppression doesn't block it", async () => {
    seedTestSend();
    suppress(OWNER.toLowerCase(), "b");

    expect((await testSend()).status).toBe(200);
  });

  it("stores nothing for a suppressed address of a deleted organisation", async () => {
    seedTestSend({ deleted: true });
    suppress(OWNER.toLowerCase(), "a");

    expect(await testSend()).toEqual(refusal(409, "recipient_suppressed"));

    expect(db.writes).toEqual([]);
  });

  it.each([{ status: "PAST_DUE" }, { status: "SUSPENDED" }, { status: "CANCELED" }, { deleted: true }])(
    "%j: refused, nothing sent, counted, reserved or stored",
    async (options) => {
      seedTestSend(options);

      expect(await testSend()).toEqual(refusal(402, "account_blocked"));

      nothingSent();
      expect(capChecks).toEqual([]);
      expect(db.writes).toEqual([]);
    },
  );

  it("blocked between the check and the meter: the same answer", async () => {
    seedTestSend();
    db.after("organization", "findMany", () =>
      void prisma.organization.update({ where: { id: "a" }, data: { status: "SUSPENDED" } }),
    );

    expect(await testSend()).toEqual(refusal(402, "account_blocked"));

    nothingSent();
  });

  it("spend cap reached: refused before the meter", async () => {
    seedTestSend();
    capAnswer = () => new Response(JSON.stringify({ scope: "daily" }), { status: 402 });

    expect(await testSend()).toEqual(refusal(402, "spend_cap_reached"));

    nothingSent();
    expect(logs()).toEqual([]);
  });

  it("allowance used up: refused", async () => {
    seedTestSend({ maxEmails: 0 });

    expect(await testSend()).toEqual(refusal(429, "email_quota_exceeded"));

    nothingSent();
  });

  it("no subscription: refused", async () => {
    seedTestSend();
    await prisma.subscription.deleteMany({ where: { organizationId: "a" } });

    expect(await testSend()).toEqual(refusal(429, "email_quota_exceeded"));

    nothingSent();
  });

  it.each([
    ["emailCampaign", "findFirst"],
    ["user", "findMany"],
    ["emailSuppression", "findFirst"],
    ["organization", "findMany"],
    ["subscription", "findUnique"],
    ["usageRecord", "findUnique"],
  ])("a failed %s.%s: 500 without its text, and nothing sent", async (model, op) => {
    seedTestSend();
    db.failOnce(model, op);

    expect(await testSend()).toEqual({ status: 500, body: { error: "internal_error" } });

    nothingSent();
    expect(logs()).toEqual([]);
  });

  it.each([
    ["answers 500", () => new Response("{}", { status: 500 })],
    ["can't be reached", () => Promise.reject(new Error("connect refused"))],
  ])("billing %s: nothing sent or counted", async (_name, answer) => {
    seedTestSend();
    capAnswer = answer;

    expect(await testSend()).toEqual({ status: 500, body: { error: "internal_error" } });

    nothingSent();
  });

  it("SMTP fails: FAILED row, the unit stays used, no vendor text or address answered or printed", async () => {
    seedTestSend();
    h.smtp.mockRejectedValue(Object.assign(new Error(`550 mailbox ${OWNER} rejected`), { responseCode: 550, command: "RCPT TO" }));

    expect(await testSend()).toEqual({ status: 500, body: { error: "internal_error" } });

    expect(logs()).toEqual([["a", OWNER, "FAILED"]]);
    expect(used()).toBe(1);
    expect(db.rows("auditLog")).toEqual([]);
    expect(printedText()).not.toContain(OWNER);
  });

  it("no answer from the mail server: may have been sent, UNKNOWN row (CAL-163)", async () => {
    seedTestSend();
    h.smtp.mockRejectedValue(Object.assign(new Error(`Timeout ${OWNER}`), { code: "ETIMEDOUT" }));

    expect(await testSend()).toEqual({
      status: 502,
      body: { error: "result_unknown", explanation: expect.stringContaining("may have been sent") },
    });

    expect(logs()).toEqual([["a", OWNER, "UNKNOWN"]]);
    expect(used()).toBe(1);
    expect(db.rows("auditLog")).toEqual([]);
  });

  it("SMTP isn't configured: not reported or logged as sent", async () => {
    seedTestSend();
    h.noSmtp = true;

    expect(await testSend()).toEqual({ status: 500, body: { error: "internal_error" } });

    expect(logs()).toEqual([["a", OWNER, "FAILED"]]);
  });

  it.each(["emailLog", "auditLog"])("the %s write fails after the email left: still ok", async (model) => {
    seedTestSend();
    db.failOnce(model, "create");

    expect(await testSend()).toEqual({ status: 200, body: { ok: true } });

    expect(mailed()).toEqual([OWNER]);
    expect(logs().filter(([, , status]) => status === "PENDING")).toEqual([]);
  });
});

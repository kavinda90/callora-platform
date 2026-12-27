/**
 * CAL-037 — with the switches off, no campaign or automation email is sent or
 * queued and no row changes: from a route, a worker, a job already queued or a
 * trigger. Switching off, drafts and editing still work. Uses the real switches.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Router } from "express";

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
type Processor = (job: unknown, token?: string) => Promise<unknown>;

const h = vi.hoisted(() => {
  process.env.RESEND_API_KEY = "re_test";
  return {
    db: undefined as unknown,
    queueAdd: vi.fn(async (..._a: unknown[]) => undefined),
    batchSend: vi.fn(async (_payload: unknown) => ["m-1"]),
    sendEmail: vi.fn(async (..._a: unknown[]) => undefined),
    metered: vi.fn(async (..._a: unknown[]) => undefined),
    processors: new Map<string, Processor>(),
  };
});

vi.mock("@callora/shared", async () => {
  const db = (await vi.importActual<Helper>("../../../../tests/_helpers/tenantDb")).createTenantDb();
  h.db = db;
  return {
    ...(await vi.importActual<object>("@callora/shared")),
    // Switching an automation is one transaction; the shared fake has none.
    prisma: new Proxy(db.prisma as Record<string, unknown>, {
      get: (target, model: string) =>
        model === "$transaction" ? (work: (tx: unknown) => unknown) => work(target) : target[model],
    }),
    meterAndCharge: h.metered,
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
vi.mock("../lib/email.js", () => ({
  sendEmail: h.sendEmail,
  sendTenantEmail: h.sendEmail,
  sendCheck: <T,>(check: T) => check,
  SendCheckError: class extends Error {},
  isSuppressed: async () => ({ suppressed: false }),
}));
vi.mock("../lib/resendClient.js", () => ({ sendResendBatch: h.batchSend, ResendError: class extends Error {} }));
// The processors as the queue would call them, for jobs that are already stored.
vi.mock("bullmq", async () => ({
  ...(await vi.importActual<object>("bullmq")),
  Worker: class {
    constructor(name: string, processor: Processor) {
      h.processors.set(name, processor);
    }
    on() {
      return this;
    }
  },
}));

import router, { enqueueAutomationRun } from "../routes/emailMarketing.js";
import { emailCampaignDispatch } from "../workers/emailCampaignWorker.js";
import { emailAutomationTick } from "../workers/emailAutomationWorker.js";
import { EMAIL_AUTOMATIONS_ENABLED, EMAIL_CAMPAIGNS_ENABLED } from "../lib/marketingSwitches.js";
import "../workers/index.js";

const call: Helper["call"] = async (...args) =>
  (await vi.importActual<Helper>("../../../../tests/_helpers/tenantDb")).call(...args);
const db = h.db as Db;

const SEQUENCE = [{ kind: "SEND_EMAIL", templateId: "tpl" }];
const MODELS = [
  "emailCampaign",
  "emailSend",
  "emailAutomation",
  "emailAutomationRun",
  "emailLog",
  "auditLog",
];
const state = () => Object.fromEntries(MODELS.map((m) => [m, structuredClone(db.rows(m))]));

function nothingStarted(before: ReturnType<typeof state>) {
  expect(h.batchSend).not.toHaveBeenCalled();
  expect(h.sendEmail).not.toHaveBeenCalled();
  expect(h.metered).not.toHaveBeenCalled();
  expect(h.queueAdd).not.toHaveBeenCalled();
  expect(state()).toEqual(before);
}

beforeEach(() => {
  db.reset();
  h.queueAdd.mockClear();
  h.batchSend.mockClear();
  h.sendEmail.mockClear();
  h.metered.mockClear();
  db.seed("coldEmailDomain", {
    id: "dom", organizationId: "org-a", domain: "a.test", status: "ACTIVE",
    spfVerified: true, dkimVerified: true, dmarcVerified: true,
  });
  db.seed("emailRecipientList", { id: "list", organizationId: "org-a" });
  db.seed("emailRecipientListMember", { id: "mem", listId: "list", email: "p@prospect.test", unsubscribedAt: null });
  for (const status of ["DRAFT", "SENDING", "SCHEDULED", "PAUSED"]) {
    db.seed("emailCampaign", {
      id: status, organizationId: "org-a", status, subject: "s", htmlBody: "<p>h</p>",
      fromName: "A", fromEmail: "news@a.test", totalRecipients: 1, totalSent: 0,
    });
    db.seed("emailCampaignList", { id: `link-${status}`, campaignId: status, listId: "list" });
  }
  db.seed("emailTemplate", { id: "tpl", organizationId: "org-a", subject: "s", htmlBody: "<p>h</p>", deletedAt: null });
  db.seed("emailAutomation", {
    id: "au", organizationId: "org-a", name: "n", trigger: "CAMPAIGN_COMPLETE",
    active: true, sequence: SEQUENCE, deletedAt: null,
  });
  db.seed("emailAutomationRun", {
    id: "run", automationId: "au", organizationId: "org-a", status: "RUNNING", currentStep: 0,
    context: { email: "p@prospect.test" }, automation: { sequence: SEQUENCE },
  });
});

it("both switches are off", () => {
  const why =
    "Marketing email must stay off until CAL-127 (unsubscribe link and postal address), CAL-157 and CAL-169 are done.";
  expect(EMAIL_CAMPAIGNS_ENABLED, why).toBe(false);
  expect(EMAIL_AUTOMATIONS_ENABLED, why).toBe(false);
});

describe.each(["SENDING", "SCHEDULED", "PAUSED"])("a queued campaign job, campaign %s", (status) => {
  const data = { campaignId: status, organizationId: "org-a", run: Date.now() };

  it.each([
    ["dispatch", () => emailCampaignDispatch({ data } as never)],
    ["dispatch, through the queue's worker", () =>
      h.processors.get("email-campaign-dispatch")!({ name: "dispatch", data })],
    ["an old batch job, through the queue's worker", () =>
      h.processors.get("email-campaign-dispatch")!({ name: "batch", data: { ...data, emails: ["p@prospect.test"] } })],
  ])("%s does nothing", async (_name, work) => {
    const before = state();
    await work();
    nothingStarted(before);
  });
});

describe("automations", () => {
  it.each([
    ["called directly", () => emailAutomationTick({ data: { runId: "run" } } as never)],
    ["through the queue's worker", () =>
      h.processors.get("email-automation")!({ name: "tick", data: { runId: "run" } }, "lock")],
  ])("a queued tick %s does nothing with a RUNNING run", async (_name, work) => {
    const before = state();
    await work();
    nothingStarted(before);
  });

  it("a trigger creates no run and queues nothing", async () => {
    const before = state();
    await enqueueAutomationRun("org-a", "CAMPAIGN_COMPLETE", { email: "p@prospect.test" });
    nothingStarted(before);
  });

  const unavailable = {
    status: 409,
    body: { error: "email_automations_unavailable", explanation: "Email automations aren't available yet." },
  };
  const draft = { name: "new", trigger: "DEAL_WON", sequence: SEQUENCE };

  it.each([
    ["POST /automations", "POST", "/automations", { ...draft, active: true }],
    ["PATCH /automations/:id", "PATCH", "/automations/au", { name: "renamed", active: true }],
    ["PATCH /automations/:id/activate", "PATCH", "/automations/au/activate", { active: true }],
  ])("%s can't switch one on", async (_name, method, path, body) => {
    const before = state();
    expect(await call(router, method, path, body)).toEqual(unavailable);
    nothingStarted(before);
  });

  it.each([
    ["PATCH /automations/:id/activate", "/automations/au/activate"],
    ["PATCH /automations/:id", "/automations/au"],
  ])("%s still switches one off", async (_name, path) => {
    expect((await call(router, "PATCH", path, { active: false })).status).toBe(200);
    expect(db.row("emailAutomation", "au")?.active).toBe(false);
  });

  it("a draft can still be saved and edited", async () => {
    for (const body of [draft, { ...draft, active: false }]) {
      const res = await call(router, "POST", "/automations", body);
      expect(res).toMatchObject({ status: 201, body: { active: false } });
    }
    expect((await call(router, "PATCH", "/automations/au", { name: "renamed" })).status).toBe(200);
    expect(db.row("emailAutomation", "au")?.name).toBe("renamed");
  });
});

it.each([["DRAFT", 204], ["SCHEDULED", 204], ["PAUSED", 204], ["SENDING", 409]])(
  "deleting a %s campaign answers %i",
  async (id, status) => {
    expect((await call(router, "DELETE", `/campaigns/${id}`)).status).toBe(status);
    expect(Boolean(db.row("emailCampaign", id)?.deletedAt)).toBe(status === 204);
  },
);

it.each([
  ["send", "DRAFT", undefined],
  ["schedule", "DRAFT", { scheduledAt: "2999-01-01T00:00:00.000Z" }],
  ["resume", "PAUSED", undefined],
])("campaign %s answers 409 and changes nothing", async (action, id, body) => {
  const before = state();
  const res = await call(router, "POST", `/campaigns/${id}/${action}`, body);
  expect(res).toMatchObject({ status: 409, body: { error: "email_campaigns_unavailable" } });
  nothingStarted(before);
});

it("deleted campaigns, lists and templates aren't listed or found (CAL-105)", async () => {
  const row = (id: string, deletedAt: Date | null) => ({ id, organizationId: "org-a", name: id, status: "DRAFT", createdAt: new Date(), deletedAt });
  const LISTS: [string, string][] = [
    ["emailCampaign", "/campaigns"],
    ["emailRecipientList", "/lists"],
    ["emailTemplate", "/templates"],
  ];
  db.reset();
  for (const [model] of LISTS) db.seed(model, row("live", null), row("gone", new Date()));
  for (const [, path] of LISTS) {
    const { items } = (await call(router, "GET", path)).body as { items: Row[] };
    expect(items.map((i) => i.id), path).toEqual(["live"]);
  }
  for (const path of ["/campaigns/gone", "/campaigns/gone/analytics", "/campaigns/gone/recipients", "/lists/gone"]) {
    expect((await call(router, "GET", path)).status, path).toBe(404);
    expect((await call(router, "GET", path.replace("gone", "live"))).status, path).not.toBe(404);
  }
  expect((await call(router, "PATCH", "/campaigns/gone", { name: "x" })).status).toBe(404);
  expect((await call(router, "DELETE", "/campaigns/gone")).status).toBe(404);
});

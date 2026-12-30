/**
 * CAL-070 — campaign-service workers do nothing for an organisation that is
 * being deleted: no Gemini, email, qualification or status change.
 *
 * Real workers and services on a fake database that HONOURS the query filters and
 * loaded relations they rely on. Each case runs the same input for a marked
 * organisation "a" and an unmarked control "b".
 */
import { describe, it, expect, vi, beforeEach, afterAll } from "vitest";
import { inspect } from "node:util";
import { prisma } from "@callora/shared";
import { callCompletedWorker } from "../workers/callCompletedWorker.js";
import { coachingDigestWorker } from "../workers/coachingDigestWorker.js";
import { scorecardWorker } from "../workers/scorecardWorker.js";
import { trialExpiryWorker } from "../workers/trialExpiryWorker.js";

const h = vi.hoisted(() => {
  process.env.LEAD_SERVICE_URL = "http://lead.test";
  process.env.NOTIFICATION_SERVICE_URL = "http://notification.test";
  process.env.BILLING_SERVICE_URL = "http://billing.test";
  process.env.COACHING_MIN_CALLS = "1";
  return {
    gemini: vi.fn(async (input: unknown) => ({
      response: {
        text: () =>
          JSON.stringify(input).includes("sales coach")
            ? JSON.stringify({ headline: "h", summary: "s", insights: [{ kind: "ACTION_ITEM", title: "t", body: "b" }] })
            : JSON.stringify({ score: 60, pacingScore: 60, interruptionScore: 60, objectionScore: 60, confirmationScore: 60, followThroughScore: 60, critique: "c" }),
      },
    })),
    progress: vi.fn(async (..._a: unknown[]) => undefined),
  };
});

vi.mock("../../../../shared/src/prisma/index", async () => ({
  default: (await vi.importActual<any>("../../../../tests/_helpers/fake-org-db")).fakeOrgDb(),
}));
vi.mock("@callora/shared", async () => ({
  ...(await vi.importActual<object>("@callora/shared")),
  ...(await vi.importActual<object>("../../../../shared/src/claims/index")),
  isOrgClosed: (await vi.importActual<any>("../../../../shared/src/quota/index")).isOrgClosed,
  isOrgBlocked: (await vi.importActual<any>("../../../../shared/src/quota/index")).isOrgBlocked,
  prisma: (await vi.importActual<any>("../../../../tests/_helpers/fake-org-db")).fakeOrgDb(),
  getSecret: async () => "dummy",
}));
vi.mock("@google/generative-ai", () => ({
  GoogleGenerativeAI: class {
    getGenerativeModel() {
      return { generateContent: h.gemini };
    }
  },
}));
vi.mock("../lib/queue.js", () => ({ publishCampaignProgress: h.progress }));

// The shape of tests/_helpers/fake-org-db.ts; importing its type would leave tsc's rootDir.
type Row = Record<string, any>;
interface FakeDb {
  reset(): void;
  seed(model: string, ...rows: Row[]): void;
  rows(model: string): Row[];
  row(model: string, id: string): Row | undefined;
  snapshot(): Record<string, Row[]>;
  onRaw(fn: () => unknown): void;
  after(model: string, op: string, fn: () => void): void;
  failOnce(model: string, op: string): void;
}
const db = prisma as unknown as FakeDb;
const MARKED = new Date("2026-12-25T00:00:00Z");
const DAY = 86_400_000;

const requests: Array<{ url: string; body: Row }> = [];
/** What billing-service does and answers when asked to cancel at Stripe. */
let billing: (orgId: string) => Response = () => Response.json({ result: "cancelled" });
/** What it answers when asked for a trial's payment (CAL-076). */
let payment: (orgId: string) => Response = () => Response.json({ result: "unpaid" });
vi.stubGlobal("fetch", async (url: any, init?: any) => {
  requests.push({ url: String(url), body: JSON.parse(init?.body ?? "{}") });
  if (String(url) === "http://billing.test/internal/overdue/cancel-subscription") return billing(requests.at(-1)!.body.orgId);
  if (String(url) === "http://billing.test/internal/trial/payment") return payment(requests.at(-1)!.body.orgId);
  const qualify = String(url).endsWith("/internal/qualify");
  return new Response(JSON.stringify(qualify ? { interestScore: 90, summary: "keen", status: "QUALIFIED" } : { ok: true }), { status: 200 });
});

const consoleSpies = (["log", "warn", "error", "info"] as const).map((m) =>
  vi.spyOn(console, m).mockImplementation(() => undefined),
);
afterAll(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

beforeEach(() => {
  db.reset();
  requests.length = 0;
  billing = () => Response.json({ result: "cancelled" });
  payment = () => Response.json({ result: "unpaid" });
  h.gemini.mockClear();
  h.progress.mockClear();
  consoleSpies.forEach((s) => s.mockClear());
});

const loggedText = () => consoleSpies.flatMap((s) => s.mock.calls).map((c) => inspect(c, { depth: 6 })).join("\n");

/** Same data for both organisations; only the mark differs. */
function seedOrg(id: string, extra: Row = {}) {
  db.seed("organization", { id, status: "ACTIVE", gdprDeletedAt: id === "a" ? MARKED : null, obFirstQualifiedAt: null, updatedAt: new Date(), ...extra });
  db.seed("user", { id: `u-${id}`, organizationId: id, role: "ADMIN", email: `owner@customer-${id}.test`, name: "Owner", emailVerified: true, createdAt: new Date() });
}

function seedCall(org: string, createdAt = new Date()) {
  db.seed("campaign", { id: `camp-${org}`, organizationId: org, name: "Spring", maxRetryAttempts: 3, retryDelayHours: 24 });
  db.seed("lead", { id: `lead-${org}`, organizationId: org, campaignId: `camp-${org}`, assignedToId: null, businessName: "Biz", phone: "+15551230000", status: "CALLED", doNotCall: false });
  db.seed("callLog", { id: `call-${org}`, leadId: `lead-${org}`, status: "COMPLETED", transcript: "Customer: yes please", duration: 90, createdAt });
}

const rowsOf = (model: string, org: string) => db.rows(model).filter((r) => r.organizationId === org);

describe("callCompleted job queued before the mark", () => {
  const run = (org: string) =>
    callCompletedWorker({ data: { vapiCallId: "v", callLogId: `call-${org}`, leadId: `lead-${org}` } } as never);

  beforeEach(() => {
    for (const org of ["a", "b"]) {
      seedOrg(org);
      seedCall(org);
    }
  });

  it("marked: no qualification, email, progress event or write", async () => {
    const before = db.snapshot();

    await expect(run("a")).resolves.toEqual({ skipped: true });

    expect(requests).toEqual([]);
    expect(h.progress).not.toHaveBeenCalled();
    expect(db.snapshot()).toEqual(before);
    expect(loggedText()).not.toContain("owner@customer-a.test");
  });

  it("control, unmarked: qualifies the lead and emails the admin", async () => {
    await run("b");

    expect(requests.map((r) => r.url)).toEqual([
      "http://lead.test/internal/qualify",
      "http://notification.test/internal/send-email",
    ]);
    expect(db.row("callLog", "call-b")!.summary).toBe("keen");
  });

  it.each(["NO_ANSWER", "VOICEMAIL"])("marked, %s: the lead is not moved", async (status) => {
    for (const id of ["a", "b"]) {
      await prisma.callLog.update({ where: { id: `call-${id}` }, data: { status, vapiCallId: `vapi-${id}` } });
      await prisma.lead.update({ where: { id: `lead-${id}` }, data: { callAttempts: 1 } });
      // Only the lead's latest attempt may re-arm it (CAL-081).
      db.seed("contactAttempt", { id: `att-${id}`, organizationId: id, leadId: `lead-${id}`, vendorId: `vapi-${id}`, stepKey: `lead:lead-${id}:1` });
    }

    await run("a");
    await run("b");

    expect(db.row("lead", "lead-a")!.status).toBe("CALLED");
    expect(db.row("lead", "lead-b")!.status).toBe("PENDING_RETRY");
  });
});

describe("weekly coaching digest", () => {
  it("analyses and emails only the unmarked organisation", async () => {
    const lastWeek = new Date(Date.now() - (((new Date().getUTCDay() + 6) % 7) + 7) * DAY);
    lastWeek.setUTCHours(12, 0, 0, 0);
    for (const org of ["a", "b"]) {
      seedOrg(org);
      seedCall(org, lastWeek);
    }
    db.onRaw(() => []);

    await coachingDigestWorker({} as never, { teamDigest: true });

    expect(h.gemini).toHaveBeenCalledTimes(1);
    expect(rowsOf("coachingDigest", "a")).toEqual([]);
    expect(rowsOf("coachingDigest", "b")).toHaveLength(1);
    expect(requests.map((r) => r.body.to)).toEqual(["owner@customer-b.test"]);
  });
});

describe("daily scorecard", () => {
  it("scores only the unmarked organisation's calls", async () => {
    for (const org of ["a", "b"]) {
      seedOrg(org);
      seedCall(org, new Date(Date.now() - 60_000));
    }

    await expect(scorecardWorker({} as never)).resolves.toMatchObject({ scored: 1 });

    expect(h.gemini).toHaveBeenCalledTimes(1);
    expect(db.rows("callScorecard").map((r) => r.callLogId)).toEqual(["call-b"]);
  });
});

describe("an organisation marked while a job is running", () => {
  /** The first AI answer marks "b", as a deletion request would. */
  const markDuringFirstAnswer = () => {
    const real = h.gemini.getMockImplementation()!;
    h.gemini.mockImplementationOnce(async (input: unknown) => {
      await prisma.organization.update({ where: { id: "b" }, data: { gdprDeletedAt: MARKED } });
      return real(input);
    });
  };

  it("scorecard: sends no further transcript to Gemini", async () => {
    seedOrg("b");
    seedCall("b", new Date(Date.now() - 60_000));
    const { id: _id, ...call } = db.row("callLog", "call-b")!;
    db.seed("callLog", { ...call, id: "call-b2" });
    markDuringFirstAnswer();
    await scorecardWorker({} as never);
    expect(h.gemini).toHaveBeenCalledTimes(1);
  });

  it("coaching: writes no organisation digest after a user's digest", async () => {
    const lastWeek = new Date(Date.now() - (((new Date().getUTCDay() + 6) % 7) + 7) * DAY);
    lastWeek.setUTCHours(12, 0, 0, 0);
    seedOrg("b");
    seedCall("b", lastWeek);
    db.onRaw(() => [{ user_id: "user-x" }]);
    await prisma.lead.update({ where: { id: "lead-b" }, data: { assignedToId: "user-x" } });
    markDuringFirstAnswer();
    await coachingDigestWorker({} as never, { teamDigest: true });
    expect(h.gemini).toHaveBeenCalledTimes(1);
  });
});

describe("trial expiry", () => {
  const seedSub = (org: string, status: string, trialEndsAt: Date) =>
    db.seed("subscription", { id: `sub-${org}`, organizationId: org, status, trialEndsAt, stripeSubscriptionId: null, stripeCustomerId: null });
  /** For each of the three jobs, a marked organisation and its unmarked twin. */
  const marked = (id: string) => ({ gdprDeletedAt: id.startsWith("a") ? MARKED : null });

  const run = () => trialExpiryWorker({} as never);

  it("sends the reminder only to the unmarked organisation", async () => {
    for (const id of ["a1", "b1"]) {
      seedOrg(id, { status: "TRIAL", ...marked(id) });
      seedSub(id, "TRIALING", new Date(Date.now() + 6.5 * DAY));
    }

    await expect(run()).resolves.toMatchObject({ sent: 1 });

    expect(requests.map((r) => r.body.to)).toEqual(["owner@customer-b1.test"]);
    expect(loggedText()).not.toContain("owner@customer-a1.test");
  });

  it("reminds nobody who is suspended, or whose trial is at Stripe (CAL-076)", async () => {
    seedOrg("b7", { status: "SUSPENDED" });
    seedOrg("b8", { status: "TRIAL" });
    for (const id of ["b7", "b8"]) seedSub(id, "TRIALING", new Date(Date.now() + 6.5 * DAY));
    void prisma.subscription.update({ where: { id: "sub-b8" }, data: { stripeSubscriptionId: "sub_x" } });
    await expect(run()).resolves.toMatchObject({ sent: 0 });
    expect(requests).toEqual([]);
  });

  it("deletes invitations 30 days after they expired, and a failure there stops nothing (CAL-259)", async () => {
    const ago = (days: number) => new Date(Date.now() - days * DAY);
    db.seed("teamInvitation", { id: "old", expiresAt: ago(31) }, { id: "expired", expiresAt: ago(29) }, { id: "open", expiresAt: ago(-6) });
    db.failOnce("teamInvitation", "deleteMany");
    await expect(run()).resolves.toMatchObject({ sent: 0 });
    expect(db.rows("teamInvitation")).toHaveLength(3);
    await run();
    expect(db.rows("teamInvitation").map((i) => i.id)).toEqual(["expired", "open"]);
  });

  it("sends no reminder to an address nobody confirmed", async () => {
    seedOrg("b9", { status: "TRIAL" });
    seedSub("b9", "TRIALING", new Date(Date.now() + 6.5 * DAY));
    await prisma.user.update({ where: { id: "u-b9" }, data: { emailVerified: false } });
    await expect(run()).resolves.toMatchObject({ sent: 0 });
    expect(requests).toEqual([]);
  });

  it("moves only the unmarked organisation's expired trial to PAST_DUE", async () => {
    for (const id of ["a2", "b2"]) {
      seedOrg(id, { status: "TRIAL", ...marked(id) });
      seedSub(id, "INCOMPLETE", new Date(Date.now() - DAY));
    }

    await expect(run()).resolves.toMatchObject({ pastDued: 1 });

    expect(db.row("organization", "a2")!.status).toBe("TRIAL");
    expect(db.row("organization", "b2")!.status).toBe("PAST_DUE");
    expect(rowsOf("auditLog", "a2")).toEqual([]);
  });

  it("cancels only the unmarked organisation that is long past due", async () => {
    for (const id of ["a3", "b3"]) {
      seedOrg(id, { status: "PAST_DUE", updatedAt: new Date(Date.now() - 20 * DAY), ...marked(id) });
      seedSub(id, "PAST_DUE", new Date(Date.now() - 40 * DAY));
    }

    await expect(run()).resolves.toMatchObject({ canceled: 1 });

    expect(db.row("organization", "a3")!.status).toBe("PAST_DUE");
    expect(db.row("subscription", "sub-a3")!.status).toBe("PAST_DUE");
    expect(db.row("organization", "b3")!.status).toBe("CANCELED");
    expect(db.row("subscription", "sub-b3")!.status).toBe("CANCELED");
    // Only that one was cancelled at Stripe (D-025).
    expect(requests.map((r) => r.body)).toEqual([{ orgId: "b3" }]);
  });

  it.each<[string, (orgId: string) => Response]>([
    ["has paid", () => Response.json({ result: "paid" })],
    ["is paying", () => Response.json({ result: "paying" })],
    ["is not overdue there", () => Response.json({ result: "not_overdue" })],
    ["Stripe failed", () => Response.json({ error: "cancel_failed" }, { status: 502 })],
    ["billing's answer makes no sense", () => new Response("<html>", { status: 200 })],
    ["billing is away", () => { throw new TypeError("fetch failed"); }],
  ])("%s: not closed, and the next one still is (CAL-125)", async (_name, answer) => {
    for (const id of ["d1", "d2"]) {
      seedOrg(id, { status: "PAST_DUE", updatedAt: new Date(Date.now() - 20 * DAY) });
      seedSub(id, "PAST_DUE", new Date(Date.now() - 40 * DAY));
    }
    billing = (orgId) => (orgId === "d1" ? answer(orgId) : Response.json({ result: "cancelled" }));
    await expect(run()).resolves.toMatchObject({ canceled: 1 });
    expect([db.row("organization", "d1")!.status, db.row("subscription", "sub-d1")!.status]).toEqual(["PAST_DUE", "PAST_DUE"]);
    expect(rowsOf("auditLog", "d1")).toEqual([]);
    expect(db.row("organization", "d2")!.status).toBe("CANCELED");
  });

  it("Stripe is asked while the account is still open", async () => {
    seedOrg("d3", { status: "PAST_DUE", updatedAt: new Date(Date.now() - 20 * DAY) });
    seedSub("d3", "PAST_DUE", new Date(Date.now() - 40 * DAY));
    const seen: unknown[] = [];
    billing = () => {
      seen.push(db.row("organization", "d3")!.status);
      return Response.json({ result: "cancelled" });
    };
    await run();
    expect(seen).toEqual(["PAST_DUE"]);
  });

  // CAL-125: each change arrives right after the job has read its list.
  const pay = (org: string) => {
    void prisma.organization.update({ where: { id: org }, data: { status: "ACTIVE" } });
    void prisma.subscription.updateMany({ where: { organizationId: org }, data: { status: "ACTIVE" } });
  };

  it("someone who pays meanwhile isn't cancelled, and the next one still is", async () => {
    for (const id of ["b4", "b5"]) {
      seedOrg(id, { status: "PAST_DUE", updatedAt: new Date(Date.now() - 20 * DAY) });
      seedSub(id, "PAST_DUE", new Date(Date.now() - 40 * DAY));
    }
    db.after("organization", "findMany", () => pay("b4"));
    await expect(run()).resolves.toMatchObject({ canceled: 1 });
    expect([db.row("organization", "b4")!.status, db.row("subscription", "sub-b4")!.status]).toEqual(["ACTIVE", "ACTIVE"]);
    expect(rowsOf("auditLog", "b4")).toEqual([]);
    expect(db.row("organization", "b5")!.status).toBe("CANCELED");
  });

  it("paid and overdue again meanwhile: the 14 days start again", async () => {
    seedOrg("b6", { status: "PAST_DUE", updatedAt: new Date(Date.now() - 20 * DAY) });
    seedSub("b6", "PAST_DUE", new Date(Date.now() - 40 * DAY));
    db.after("organization", "findMany", () => void prisma.organization.update({ where: { id: "b6" }, data: { updatedAt: new Date() } }));
    await expect(run()).resolves.toMatchObject({ canceled: 0 });
    expect([db.row("organization", "b6")!.status, db.row("subscription", "sub-b6")!.status]).toEqual(["PAST_DUE", "PAST_DUE"]);
  });

  it.each(["PAST_DUE", "TRIAL"])("%s, deleted meanwhile: only the deletion changes the status", async (status) => {
    seedOrg("b8", { status, updatedAt: new Date(Date.now() - 20 * DAY) });
    seedSub("b8", "INCOMPLETE", new Date(Date.now() - 40 * DAY));
    const remove = () => void prisma.organization.updateMany({ where: { id: "b8" }, data: { gdprDeletedAt: MARKED } });
    if (status === "TRIAL") db.after("subscription", "findMany", () => db.after("subscription", "findMany", remove));
    else db.after("organization", "findMany", remove);
    await expect(run()).resolves.toMatchObject({ pastDued: 0, canceled: 0 });
    expect(db.row("organization", "b8")!.status).toBe(status);
  });

  it("one that fails is reported, and the next one is still closed", async () => {
    for (const id of ["c1", "c2"]) {
      seedOrg(id, { status: "PAST_DUE", updatedAt: new Date(Date.now() - 20 * DAY) });
      seedSub(id, "PAST_DUE", new Date(Date.now() - 40 * DAY));
    }
    db.failOnce("subscription", "updateMany");
    await expect(run()).resolves.toMatchObject({ canceled: 1 });
    expect(["c1", "c2"].map((id) => db.row("organization", id)!.status)).toEqual(["PAST_DUE", "CANCELED"]);
  });

  it("someone who pays while their trial expires isn't locked out", async () => {
    seedOrg("b7", { status: "TRIAL" });
    seedSub("b7", "INCOMPLETE", new Date(Date.now() - DAY));
    // The second list of subscriptions is the one of expired trials.
    db.after("subscription", "findMany", () => db.after("subscription", "findMany", () => pay("b7")));
    await expect(run()).resolves.toMatchObject({ pastDued: 0 });
    expect(db.row("organization", "b7")!.status).toBe("ACTIVE");
  });

  // CAL-076
  const over = (id: string, org: Row = {}, sub: Row = {}) => {
    seedOrg(id, { status: "TRIAL", ...org });
    db.seed("subscription", { id: `sub-${id}`, organizationId: id, status: "TRIALING", stripeSubscriptionId: null, stripeCustomerId: null, trialEndsAt: new Date(Date.now() - DAY), ...sub });
  };
  const states = (...ids: string[]) => ids.map((id) => db.row("organization", id)!.status);

  it("a trial that is over is paused once, and never closed for it", async () => {
    over("t1");
    await expect(run()).resolves.toMatchObject({ pastDued: 1 });
    await expect(run()).resolves.toMatchObject({ pastDued: 0 });
    void prisma.organization.update({ where: { id: "t1" }, data: { updatedAt: new Date(Date.now() - 90 * DAY) } });
    await expect(run()).resolves.toMatchObject({ canceled: 0 });
    expect(states("t1")).toEqual(["PAST_DUE"]);
    expect(rowsOf("auditLog", "t1").map((r) => [r.action, r.metadata])).toEqual([["ORG_STATUS_PAST_DUE", { reason: "trial_expired" }]]);
  });

  it("not paused: still running, at Stripe, active, suspended", async () => {
    over("t1", {}, { trialEndsAt: new Date(Date.now() + 3 * DAY) });
    over("t2", {}, { stripeSubscriptionId: "sub_x" });
    over("t3", { status: "ACTIVE" }, { status: "ACTIVE" });
    over("t4", { status: "SUSPENDED" });
    await expect(run()).resolves.toMatchObject({ pastDued: 0 });
    expect(states("t1", "t2", "t3", "t4")).toEqual(["TRIAL", "TRIAL", "ACTIVE", "SUSPENDED"]);
  });

  it.each<[string, () => Response]>([
    ["paid", () => Response.json({ result: "paid" })],
    ["paying", () => Response.json({ result: "paying" })],
    ["an answer that makes no sense", () => new Response("<html>")],
    ["a failure", () => Response.json({ error: "check_failed" }, { status: 502 })],
    ["no answer", () => { throw new TypeError("fetch failed"); }],
  ])("billing says %s: not paused, and the next one still is", async (_name, answer) => {
    over("t1");
    over("t2");
    payment = (orgId) => (orgId === "t1" ? answer() : Response.json({ result: "unpaid" }));
    await expect(run()).resolves.toMatchObject({ pastDued: 1 });
    expect(states("t1", "t2")).toEqual(["TRIAL", "PAST_DUE"]);
    expect(rowsOf("auditLog", "t1")).toEqual([]);
  });

  it.each<[string, () => void]>([
    ["pays", () => pay("t1")],
    ["gets more days", () => void prisma.subscription.updateMany({ where: { organizationId: "t1" }, data: { trialEndsAt: new Date(Date.now() + DAY) } })],
    ["is suspended", () => void prisma.organization.update({ where: { id: "t1" }, data: { status: "SUSPENDED" } })],
  ])("someone who %s after billing was asked isn't paused", async (_name, meanwhile) => {
    over("t1");
    payment = () => { meanwhile(); return Response.json({ result: "unpaid" }); };
    await expect(run()).resolves.toMatchObject({ pastDued: 0 });
    expect(states("t1")).not.toEqual(["PAST_DUE"]);
    expect(rowsOf("auditLog", "t1")).toEqual([]);
  });

  it("if the audit row can't be saved, the trial isn't paused either", async () => {
    over("t1");
    db.failOnce("auditLog", "create");
    await expect(run()).resolves.toMatchObject({ pastDued: 0 });
    expect(states("t1")).toEqual(["TRIAL"]);
  });

  it("paused trials that have been to the payment page are looked up again, others aren't", async () => {
    over("t1", { status: "PAST_DUE" }, { stripeCustomerId: "cus_1" });
    over("t2", { status: "PAST_DUE" });
    over("t3", { status: "PAST_DUE" });
    db.seed("tenantProvisioning", { id: "prov-t3", organizationId: "t3", stripeCustomerId: "cus_3" });
    await run();
    expect(requests.map((r) => r.body)).toEqual([{ orgId: "t1" }, { orgId: "t3" }]);
  });
});

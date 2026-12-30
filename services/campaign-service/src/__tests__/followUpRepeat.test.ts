/**
 * CAL-037 — the call follow-up is safe to repeat: one qualification and one
 * email per call, and retries counted per number.
 *
 * The real worker and claims on a fake database that honours query filters.
 * `fetch` stands in for lead-service and notification-service.
 */
import { inspect } from "node:util";
import { describe, it, expect, vi, beforeEach, afterAll } from "vitest";
import { expireClaims, prisma } from "@callora/shared";
import { callCompletedWorker } from "../workers/callCompletedWorker.js";
import { judgeMissedCalls } from "../workers/missedCalls.js";

const h = vi.hoisted(() => {
  process.env.LEAD_SERVICE_URL = "http://lead.test";
  process.env.NOTIFICATION_SERVICE_URL = "http://notification.test";
  return {
    progress: vi.fn(async (..._a: unknown[]) => undefined),
    /** Row locks asked for, as (campaign, organisation). */
    locks: [] as unknown[][],
  };
});

vi.mock("../../../../shared/src/prisma/index", async () => ({
  default: (await vi.importActual<any>("../../../../tests/_helpers/fake-org-db")).fakeOrgDb(),
}));
vi.mock("@callora/shared", async () => {
  const fake = (await vi.importActual<any>("../../../../tests/_helpers/fake-org-db")).fakeOrgDb();
  // The fake has no row locks: a transaction that asks for one holds it to its end.
  const held = new Map<string, Promise<void>>();
  const $transaction = async (fn: (tx: unknown) => Promise<unknown>) => {
    const releases: (() => void)[] = [];
    const tx = new Proxy(fake, {
      get: (t, p: string) =>
        p === "$queryRaw"
          ? async (sql: TemplateStringsArray, ...values: unknown[]) => {
              if (!sql.join("?").includes("FOR NO KEY UPDATE")) return [];
              h.locks.push(values);
              const key = String(values[0]);
              const before = held.get(key);
              held.set(key, new Promise<void>((done) => releases.push(done)));
              await before;
              return [];
            }
          : t[p],
    });
    try {
      return await fn(tx);
    } finally {
      releases.forEach((r) => r());
    }
  };
  return {
    ...(await vi.importActual<object>("@callora/shared")),
    ...(await vi.importActual<object>("../../../../shared/src/claims/index")),
    prisma: new Proxy(fake, { get: (t, p: string) => (p === "$transaction" ? $transaction : t[p]) }),
  };
});
vi.mock("../lib/queue.js", () => ({ publishCampaignProgress: h.progress }));

// The shape of tests/_helpers/fake-org-db.ts; importing its type would leave tsc's rootDir.
type Row = Record<string, any>;
interface FakeDb {
  reset(): void;
  seed(model: string, ...rows: Row[]): void;
  rows(model: string): Row[];
  row(model: string, id: string): Row | undefined;
  failOnce(model: string, op: string, error?: Error): void;
}
const db = prisma as unknown as FakeDb;

const ADMIN = "owner@customer-a.test";
const PHONE = "+15550001111";
const TRANSCRIPT = "Customer: yes please, call me tomorrow";

const qualified = () => Response.json({ interestScore: 9, summary: "keen", status: "QUALIFIED" });
const status = (code: number) => () => Response.json({ error: "x" }, { status: code });
const fails = (code?: string, name = "TypeError") => () => {
  throw Object.assign(new Error("fetch failed"), { name, cause: code ? { code } : undefined });
};
const qualifies: Row[] = [];
const emails: Row[] = [];
let lead: () => Response | Promise<Response>;
let mail: () => Response;
vi.stubGlobal("fetch", async (url: any, init?: any) => {
  const body = JSON.parse(init?.body ?? "{}");
  if (String(url).endsWith("/internal/qualify")) {
    qualifies.push(body);
    return lead();
  }
  emails.push(body);
  return mail();
});

const spies = (["log", "warn", "error", "info"] as const).map((m) =>
  vi.spyOn(console, m).mockImplementation(() => undefined),
);
const stdout = vi.spyOn(process.stdout, "write");
afterAll(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
const logged = () =>
  [...spies.flatMap((s) => s.mock.calls), ...stdout.mock.calls].map((c) => inspect(c, { depth: 6 })).join("\n");

function seedLead(id: string, extra: Row = {}) {
  db.seed("lead", {
    id, organizationId: "a", campaignId: "camp-a", businessName: "Biz", phone: PHONE,
    status: "CALLED", callAttempts: 1, doNotCall: false, deletedAt: null, ...extra,
  });
}
function seedCall(id: string, leadId: string, extra: Row = {}) {
  db.seed("callLog", { id, leadId, status: "COMPLETED", transcript: TRANSCRIPT, vapiCallId: `v-${id}`, summary: null, createdAt: new Date(), ...extra });
}
/** The claim of a campaign call, whose call log is `v-<callId>`. */
function seedAttempt(callId: string, leadId: string, extra: Row = {}) {
  db.seed("contactAttempt", {
    id: `att-${callId}`, organizationId: "a", campaignId: "camp-a", leadId, channel: "CALL", state: "ACCEPTED",
    stepKey: `lead:${leadId}:1`, destination: PHONE, vendorId: `v-${callId}`, units: 1, ...extra,
  });
}

beforeEach(() => {
  db.reset();
  db.seed("organization", { id: "a", status: "ACTIVE", gdprDeletedAt: null, obFirstQualifiedAt: null });
  db.seed("organization", { id: "b", status: "ACTIVE", gdprDeletedAt: null, obFirstQualifiedAt: null });
  // First in the table, so that a missing filter finds them.
  db.seed("user", { id: "u-b", organizationId: "b", role: "ADMIN", email: "owner@customer-b.test", name: "B", emailVerified: true });
  db.seed("user", { id: "u-m", organizationId: "a", role: "MEMBER", email: "member@customer-a.test", name: "M", emailVerified: true });
  db.seed("user", { id: "u-n", organizationId: "a", role: "ADMIN", email: "unconfirmed@customer-a.test", name: "N", emailVerified: false });
  db.seed("user", { id: "u-a", organizationId: "a", role: "ADMIN", email: ADMIN, name: "Owner", emailVerified: true });
  db.seed("campaign", { id: "camp-a", organizationId: "a", name: "Spring", maxRetryAttempts: 3, retryDelayHours: 24 });
  qualifies.length = 0;
  emails.length = 0;
  h.locks.length = 0;
  h.progress.mockReset();
  lead = qualified;
  mail = () => Response.json({ ok: true });
  spies.forEach((s) => s.mockClear());
  stdout.mockClear();
});

const run = (callLogId = "c1", leadId = "l1") =>
  callCompletedWorker({ data: { vapiCallId: `v-${callLogId}`, callLogId, leadId } } as never);
const claims = () => db.rows("contactAttempt").filter((r) => r.stepKey.startsWith("after-call:"));

describe("once per call", () => {
  beforeEach(() => {
    seedLead("l1");
    seedCall("c1", "l1");
  });

  it("the same job again, long after: one request, one email", async () => {
    await run();
    await run();
    expect(qualifies).toHaveLength(1);
    expect(emails).toHaveLength(1);
  });

  it("the email goes to the admin, and the milestone is set, of the lead's own organisation", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout");
    await run();
    expect(emails.map((e) => e.to)).toEqual([ADMIN]);
    expect(emails[0].data).not.toHaveProperty("calledAt");
    expect(db.row("organization", "a")!.obFirstQualifiedAt).toBeInstanceOf(Date);
    expect(db.row("organization", "b")!.obFirstQualifiedAt).toBeNull();
    expect(timeout).toHaveBeenCalledWith(60_000);
    timeout.mockRestore();
  });

  it.each([
    ["QUALIFIED", 1, 1],
    ["CALLED", 10, 0],
  ])("the AI's verdict decides, not the score: %s with %i", async (verdict, interestScore, sent) => {
    lead = () => Response.json({ interestScore, summary: "s", status: verdict });
    await run();
    expect(emails).toHaveLength(sent);
    if (sent) expect(emails[0].data).toMatchObject({ lead: { interestScore }, leadUrl: expect.stringMatching(/\/campaigns\/camp-a$/) });
  });

  it("the organisation asks to be deleted while the AI answers: no email", async () => {
    lead = async () => {
      await prisma.organization.update({ where: { id: "a" }, data: { gdprDeletedAt: new Date() } });
      return qualified();
    };
    await run();
    expect(qualifies).toHaveLength(1);
    expect(emails).toEqual([]);
  });

  it("nobody has confirmed their address: no email", async () => {
    await prisma.user.updateMany({ where: { id: "u-a" }, data: { emailVerified: false } });
    await run();
    expect(emails).toEqual([]);
    expect(db.row("callLog", "c1")!.summary).toBe("keen");
  });

  it("the same job twice at once: one request, one email", async () => {
    await Promise.all([run(), run()]);
    expect(qualifies).toHaveLength(1);
    expect(emails).toHaveLength(1);
  });

  it("the claim is no contact: no unit, no campaign, not a call", async () => {
    await run();
    expect(claims()).toEqual([
      expect.objectContaining({
        stepKey: "after-call:c1", organizationId: "a", leadId: "l1", channel: "EMAIL", units: 0,
        campaignId: null, destination: "", state: "ACCEPTED", vendorId: "after-call:c1",
      }),
    ]);
    expect(db.rows("usageRecord")).toEqual([]);
  });

  it("'ended' without a transcript, then the report: qualified once", async () => {
    db.reset();
    db.seed("organization", { id: "a", status: "ACTIVE", gdprDeletedAt: null });
    seedLead("l1");
    seedCall("c1", "l1", { transcript: null });
    await run();
    expect(qualifies).toEqual([]);
    expect(claims()).toEqual([]);

    await prisma.callLog.update({ where: { id: "c1" }, data: { transcript: TRANSCRIPT } });
    await run();
    expect(qualifies).toHaveLength(1);
  });

  it("a claim that is taken: no request or email, the progress event still goes", async () => {
    await run();
    h.progress.mockClear();
    await expect(run()).resolves.toEqual({ ok: true, qualified: false });
    expect(h.progress).toHaveBeenCalledTimes(1);
  });

  it.each([["CLAIMED", true], ["UNKNOWN", true], ["ACCEPTED", false]])("a taken claim that is %s: logged %s", async (state, warns) => {
    await run();
    await prisma.contactAttempt.updateMany({ where: { stepKey: "after-call:c1" }, data: { state: state as "CLAIMED" } });
    spies.forEach((s) => s.mockClear());
    await run();
    expect(logged().includes("call c1 may have no summary")).toBe(warns);
    expect(qualifies).toHaveLength(1);
  });

  it("another lead's call log is not used", async () => {
    seedLead("l2", { organizationId: "b" });
    await expect(run("c1", "l2")).resolves.toEqual({ skipped: true });
    expect(qualifies).toEqual([]);
  });

  it("an overdue organisation's finished call is still qualified", async () => {
    await prisma.organization.update({ where: { id: "a" }, data: { status: "PAST_DUE" } });
    await run();
    expect(qualifies).toHaveLength(1);
  });

  it("without LEAD_SERVICE_URL: no claim, one log line; the call can be qualified later", async () => {
    delete process.env.LEAD_SERVICE_URL;
    try {
      await run();
    } finally {
      process.env.LEAD_SERVICE_URL = "http://lead.test";
    }
    expect(qualifies).toEqual([]);
    expect(claims()).toEqual([]);
    expect(spies[1].mock.calls).toHaveLength(1);
    await run();
    expect(qualifies).toHaveLength(1);
  });
});

describe("the AI promised a call back (CAL-301)", () => {
  const event = (id: string, extra: Row = {}) =>
    db.seed("callToolEvent", { id, organizationId: "a", callLogId: "c1", toolName: "request_call_back", argsJson: { reason: "A price for ten seats" }, errorMessage: null, createdAt: new Date(0), ...extra });
  const callBacks = () => emails.filter((e) => e.template === "callBack");
  beforeEach(() => {
    seedLead("l1");
    seedCall("c1", "l1");
  });

  it("each confirmed admin gets one email, once per call, however often the job runs", async () => {
    db.seed("user", { id: "u-a2", organizationId: "a", role: "ADMIN", email: "second@customer-a.test", name: null, emailVerified: true });
    event("e1");
    event("e2");
    event("e3", { argsJson: { reason: "Only mornings" }, createdAt: new Date(1) });
    await Promise.all([run(), run()]);
    await run();
    expect(callBacks().map((e) => e.to)).toEqual([ADMIN, "second@customer-a.test"]);
    expect(callBacks()[0].data).toEqual({
      adminName: "Owner", businessName: "Biz", phone: PHONE, reason: "A price for ten seats\nOnly mornings", tasksUrl: expect.stringMatching(/\/tasks$/),
    });
    expect(db.rows("contactAttempt").find((r) => r.stepKey === "call-back-email:c1:u-a")).toMatchObject({ units: 0, campaignId: null, state: "ACCEPTED" });
  });

  it("also when nobody can judge the call, and without a reason", async () => {
    lead = status(429);
    event("e1", { argsJson: null });
    await run();
    expect(callBacks()).toHaveLength(1);
    expect(callBacks()[0].data.reason).toBe("");
  });

  it.each<[string, () => unknown]>([
    ["nothing was promised", () => undefined],
    ["the request failed", () => event("e1", { errorMessage: "Error" })],
    ["another tool", () => event("e1", { toolName: "lookup_pricing" })],
    ["another customer's event", () => event("e1", { organizationId: "b" })],
    ["another call", () => event("e1", { callLogId: "c9" })],
    ["a customer being deleted", () => { event("e1"); return prisma.organization.update({ where: { id: "a" }, data: { gdprDeletedAt: new Date() } }); }],
    ["a demo", () => { event("e1"); return prisma.campaign.update({ where: { id: "camp-a" }, data: { name: "__DEMO__" } }); }],
    ["they don't want to be called", () => { event("e1"); return prisma.lead.update({ where: { id: "l1" }, data: { doNotCall: true } }); }],
  ])("no email: %s", async (_what, given) => {
    await given();
    await run();
    expect(callBacks()).toEqual([]);
  });

  it.each([["no connection", () => fails("ECONNREFUSED")], ["email isn't set up", () => status(503)]])(
    "certainly not sent (%s): tried again, for that admin only, and the call is judged once", async (_what, answer) => {
      db.seed("user", { id: "u-a2", organizationId: "a", role: "ADMIN", email: "second@customer-a.test", name: null, emailVerified: true });
      event("e1");
      const down = answer();
      mail = () => (emails.at(-1)!.to === ADMIN && emails.at(-1)!.template === "callBack" ? down() : Response.json({ ok: true }));
      await expect(run()).rejects.toThrow("call-back email not sent");
      expect(qualifies).toHaveLength(1);
      mail = () => Response.json({ ok: true });
      await expect(run()).resolves.toMatchObject({ ok: true });
      expect(callBacks().map((e) => e.to)).toEqual([ADMIN, "second@customer-a.test", ADMIN]);
      expect(qualifies).toHaveLength(1);
    });

  it("asked for a person, then not to be called: no email, and the open task warns once", async () => {
    event("e1");
    const task = { organizationId: "a", leadId: "l1", title: "Call back: Biz", description: "Phone: 1", completed: false, deletedAt: null };
    db.seed("task", { ...task, id: "t1" }, { ...task, id: "t2", completed: true }, { ...task, id: "t3", title: "Send a quote" }, { ...task, id: "t4", organizationId: "b" });
    await prisma.lead.update({ where: { id: "l1" }, data: { doNotCall: true } });
    await run();
    await run();
    expect(callBacks()).toEqual([]);
    expect(db.rows("task").map((t) => t.description)).toEqual([expect.stringMatching(/^Don't call: .+\nPhone: 1$/), "Phone: 1", "Phone: 1", "Phone: 1"]);
  });

  it("a failed email neither fails the job nor stops the others, and nothing personal is logged", async () => {
    db.seed("user", { id: "u-a2", organizationId: "a", role: "ADMIN", email: "second@customer-a.test", name: null, emailVerified: true });
    event("e1");
    mail = fails("ECONNRESET") as never;
    await expect(run()).resolves.toMatchObject({ ok: true });
    await run();
    expect(callBacks()).toHaveLength(2);
    for (const secret of [ADMIN, PHONE, "ten seats"]) expect(logged()).not.toContain(secret);
  });
});

describe("calls missed because no AI usage was left (CAL-287)", () => {
  const HOUR = 3_600_000;
  const missedCall = (id: string, extra: Row = {}, claim: Row = {}) => {
    seedLead(`l-${id}`);
    seedCall(id, `l-${id}`, { createdAt: new Date(Date.now() - 72 * HOUR), ...extra });
    db.seed("contactAttempt", {
      id: `m-${id}`, organizationId: "a", leadId: `l-${id}`, channel: "EMAIL", state: "RELEASED", stepKey: `after-call:${id}`,
      destination: "", units: 0, claimedAt: new Date(Date.now() - HOUR), settledAt: new Date(Date.now() - HOUR), ...claim,
    });
  };
  const asked = () => qualifies.map((q) => q.callLogId);
  beforeEach(() => {
    db.seed("plan", { id: "p", maxGeminiTokensPerMonth: 1000 });
    for (const org of ["a", "b"]) db.seed("subscription", { id: `s-${org}`, organizationId: org, planId: "p" });
  });
  const used = (aiTokens: number) =>
    db.seed("usageRecord", { id: "u", organizationId: "a", aiTokens, periodStart: new Date(Date.now() - HOUR), periodEnd: new Date(Date.now() + HOUR) });

  it("refused when it ends, judged later, once, and the email says when the call was", async () => {
    seedLead("l1");
    const createdAt = new Date(Date.now() - 30 * HOUR);
    seedCall("c1", "l1", { createdAt });
    lead = status(429);
    await expect(run()).resolves.toMatchObject({ ok: true });
    await judgeMissedCalls();
    expect(qualifies).toHaveLength(1); // its own job may still be trying

    await prisma.contactAttempt.updateMany({ where: { stepKey: "after-call:c1" }, data: { claimedAt: new Date(Date.now() - HOUR) } });
    lead = qualified;
    await judgeMissedCalls();
    await judgeMissedCalls();
    expect(qualifies).toHaveLength(2);
    expect(emails).toEqual([expect.objectContaining({ template: "qualifiedLead", to: ADMIN })]);
    expect(emails[0].data.calledAt).toBe(createdAt.toISOString());
    expect(db.row("callLog", "c1")!.summary).toBe("keen");
  });

  it("still no room: one question for the customer, not one per call", async () => {
    for (const id of ["m1", "m2", "m3"]) missedCall(id);
    lead = status(429);
    await judgeMissedCalls();
    expect(qualifies).toHaveLength(1);
    expect(emails).toEqual([]);
  });

  it("a call that is refused doesn't stand in the way of the others", async () => {
    missedCall("bad", { createdAt: new Date(Date.now() - HOUR) });
    missedCall("m1");
    lead = () => (qualifies.at(-1)!.callLogId === "bad" ? status(404)() : qualified());
    await judgeMissedCalls();
    expect(asked()).toEqual(["bad", "m1"]);
  });

  it("20 a round for each customer, the newest first, and those that can't be judged don't count", async () => {
    for (let i = 0; i < 25; i++) missedCall(`gone${i}`, { transcript: null, createdAt: new Date() });
    for (let i = 0; i < 25; i++) missedCall(`m${i}`, { createdAt: new Date(Date.now() - (72 + i) * HOUR) });
    await judgeMissedCalls();
    expect(asked()).toEqual(Array.from({ length: 20 }, (_, i) => `m${i}`));
    await judgeMissedCalls();
    expect(new Set(asked()).size).toBe(25);
  });

  it("calls with a newer conversation don't stand in the way of older ones", async () => {
    for (let i = 0; i < 20; i++) {
      missedCall(`old${i}`, { createdAt: new Date(Date.now() - 2 * HOUR) });
      seedCall(`new${i}`, `l-old${i}`);
    }
    missedCall("m1");
    await judgeMissedCalls();
    expect(asked()).toEqual(["m1"]);
  });

  it.each([[799, 1], [800, 0]])("a fifth of the month's AI usage is kept for new calls: %i of 1000 used", async (tokens, times) => {
    missedCall("m1");
    used(tokens);
    await judgeMissedCalls();
    expect(qualifies).toHaveLength(times);
  });

  it("stops after three without an answer, and after three customers whose calls can't be sent", async () => {
    for (let i = 0; i < 6; i++) missedCall(`m${i}`);
    lead = status(500);
    await judgeMissedCalls();
    expect(qualifies).toHaveLength(3);

    qualifies.length = 0;
    for (const org of ["c", "d", "e", "f"]) {
      db.seed("organization", { id: org, status: "ACTIVE", gdprDeletedAt: null });
      db.seed("subscription", { id: `s-${org}`, organizationId: org, planId: "p" });
      missedCall(`of-${org}`, {}, { organizationId: org });
      await prisma.lead.update({ where: { id: `l-of-${org}` }, data: { organizationId: org } });
      await prisma.campaign.create({ data: { id: `camp-${org}`, organizationId: org, name: "Own" } });
    }
    lead = status(503);
    await judgeMissedCalls();
    expect(qualifies).toHaveLength(3);
  });

  it("two rounds at once: judged once", async () => {
    missedCall("m1");
    await Promise.all([judgeMissedCalls(), judgeMissedCalls()]);
    expect(qualifies).toHaveLength(1);
    expect(emails).toHaveLength(1);
  });

  it.each<[string, () => unknown]>([
    ["overdue", () => prisma.organization.update({ where: { id: "a" }, data: { status: "PAST_DUE" } })],
    ["being deleted", () => prisma.organization.update({ where: { id: "a" }, data: { gdprDeletedAt: new Date() } })],
    ["a call older than 35 days", () => prisma.callLog.update({ where: { id: "m1" }, data: { createdAt: new Date(Date.now() - 36 * 24 * HOUR) } })],
    ["a demo", () => prisma.campaign.update({ where: { id: "camp-a" }, data: { name: "__DEMO__" } })],
    ["an erased conversation", () => prisma.callLog.update({ where: { id: "m1" }, data: { transcript: "[REDACTED]" } })],
    ["they have talked since", () => seedCall("newer", "l-m1", { createdAt: new Date() })],
    ["no subscription", () => prisma.subscription.deleteMany({ where: { organizationId: "a" } })],
    ["a deleted lead", () => prisma.lead.update({ where: { id: "l-m1" }, data: { deletedAt: new Date() } })],
    ["another customer's lead", () => prisma.lead.update({ where: { id: "l-m1" }, data: { organizationId: "b" } })],
    ["judged already", () => prisma.contactAttempt.update({ where: { id: "m-m1" }, data: { state: "ACCEPTED" } })],
    ["another kind of claim", () => prisma.contactAttempt.update({ where: { id: "m-m1" }, data: { stepKey: "lead:l1:1" } })],
  ])("nothing is asked: %s", async (_what, given) => {
    missedCall("m1");
    await given();
    await judgeMissedCalls();
    expect(qualifies).toEqual([]);
  });

  it("the AI can't be reached for one customer: the next one's calls are judged", async () => {
    missedCall("m1");
    missedCall("m2", {}, { organizationId: "b" });
    await prisma.lead.update({ where: { id: "l-m2" }, data: { organizationId: "b" } });
    lead = () => (qualifies.at(-1)!.organizationId === "a" ? status(503)() : qualified());
    await judgeMissedCalls();
    expect(asked().sort()).toEqual(["m1", "m2"]);
  });

  it("no email about someone who doesn't want to be called", async () => {
    missedCall("m1");
    await prisma.lead.update({ where: { id: "l-m1" }, data: { doNotCall: true } });
    await judgeMissedCalls();
    expect(emails).toEqual([]);
  });
});

describe("the answers of /internal/qualify", () => {
  beforeEach(() => {
    seedLead("l1");
    seedCall("c1", "l1");
  });

  it.each([
    ["503", status(503)],
    ["a refused connection", fails("ECONNREFUSED")],
  ])("%s: no request was made, so the claim is released and the job fails", async (_n, answer) => {
    lead = answer;
    await expect(run()).rejects.toThrow("qualification unavailable");
    expect(claims()[0].state).toBe("RELEASED");
    expect(emails).toEqual([]);

    lead = qualified;
    await run();
    expect(qualifies).toHaveLength(2);
    expect(emails).toHaveLength(1);
  });

  it.each([400, 404, 409, 429])("%i: released, no email, the job goes on", async (code) => {
    lead = status(code);
    await expect(run()).resolves.toEqual({ ok: true, qualified: false });
    expect(claims()[0].state).toBe("RELEASED");
    expect(emails).toEqual([]);
    expect(h.progress).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["500", status(500)],
    ["502", status(502)],
    ["a timeout", fails(undefined, "TimeoutError")],
    ["a lost connection", fails("ECONNRESET")],
  ])("%s: maybe made, so it is not repeated", async (_n, answer) => {
    lead = answer;
    await expect(run()).resolves.toEqual({ ok: true, qualified: false });
    expect(claims()[0].state).toBe("CLAIMED");

    lead = qualified;
    await run();
    expect(qualifies).toHaveLength(1);
    expect(emails).toEqual([]);

    // The sweep: unknown, with no lead or usage touched.
    await prisma.contactAttempt.update({ where: { id: claims()[0].id }, data: { claimedAt: new Date(0) } });
    await expect(expireClaims(120_000)).resolves.toBe(1);
    expect(claims()[0].state).toBe("UNKNOWN");
    expect(db.row("lead", "l1")!.status).toBe("CALLED");
    await run();
    expect(qualifies).toHaveLength(1);
  });

  it("a 2xx whose body is lost: accepted and not repeated", async () => {
    lead = () => new Response("{", { status: 200 });
    await expect(run()).resolves.toEqual({ ok: true, qualified: false });
    expect(claims()[0].state).toBe("ACCEPTED");
  });
});

describe("after the request", () => {
  beforeEach(() => {
    seedLead("l1");
    seedCall("c1", "l1");
  });

  it.each([
    ["the milestone", () => db.failOnce("organization", "updateMany")],
    ["the summary", () => db.failOnce("callLog", "update")],
    ["the claim's settling", () => db.failOnce("contactAttempt", "updateMany")],
    ["the admin lookup", () => db.failOnce("user", "findFirst")],
    ["the opt-out check", () => db.failOnce("lead", "findFirst")],
    ["the email", () => (mail = status(500))],
    ["the progress event", () => h.progress.mockRejectedValue(new Error("redis down"))],
  ])("a failure in %s does not fail the job", async (_n, broken) => {
    broken();
    await expect(run()).resolves.toMatchObject({ ok: true });
    expect(qualifies).toHaveLength(1);
  });

  it.each([{ doNotCall: true }, { status: "DO_NOT_CALL" }])("no email about a lead with %j", async (optOut) => {
    lead = async () => {
      // Opted out while the request ran.
      await prisma.lead.update({ where: { id: "l1" }, data: optOut });
      return qualified();
    };
    await run();
    expect(emails).toEqual([]);
  });

  it("logs no number, address, transcript or step key", async () => {
    lead = fails("ECONNRESET");
    mail = status(500);
    await run();
    db.failOnce("contactAttempt", "createMany", new Error(`bad ${ADMIN} after-call:c2`));
    seedCall("c2", "l1");
    const error = await run("c2").then(() => null, (e: Error) => e);
    expect(error!.message).toBe("after-call claim failed");
    for (const secret of [ADMIN, PHONE, TRANSCRIPT, "after-call:"]) expect(logged()).not.toContain(secret);
  });
});

describe("retries are counted per number", () => {
  const noAnswer = (callId: string, leadId: string, attempt: Row = {}, leadRow: Row = {}) => {
    seedLead(leadId, leadRow);
    seedCall(callId, leadId, { status: "NO_ANSWER", transcript: null });
    seedAttempt(callId, leadId, attempt);
  };
  const statusOf = (id: string) => db.row("lead", id)!.status;
  const max = (maxRetryAttempts: number) =>
    prisma.campaign.update({ where: { id: "camp-a" }, data: { maxRetryAttempts } });
  const waitingAgain = () => db.rows("lead").filter((l) => l.status === "PENDING_RETRY").length;

  it("locks the campaign row of the lead's organisation", async () => {
    noAnswer("c1", "l1");
    await run();
    expect(h.locks).toEqual([["camp-a", "a"]]);
    expect(statusOf("l1")).toBe("PENDING_RETRY");
  });

  it("another organisation's attempt or lead neither allows nor stops a retry", async () => {
    noAnswer("c1", "l1");
    db.seed("contactAttempt", { ...db.row("contactAttempt", "att-c1"), id: "att-b", organizationId: "b", stepKey: "lead:l1:9", vendorId: "v-c1" });
    seedLead("l2", { organizationId: "b", status: "PENDING_RETRY" });
    seedAttempt("c2", "l2");
    await run();
    expect(statusOf("l1")).toBe("PENDING_RETRY");
  });

  it("twins with a maximum of 1: the first is re-armed, the second, called by hand, is not", async () => {
    await max(1);
    noAnswer("c1", "l1");
    await run();
    noAnswer("c2", "l2");
    await run("c2", "l2");
    expect([statusOf("l1"), statusOf("l2")]).toEqual(["PENDING_RETRY", "CALLED"]);
  });

  it("twins both called, maximum 1: the number has had its calls, neither is re-armed", async () => {
    await max(1);
    noAnswer("c1", "l1");
    noAnswer("c2", "l2");
    await Promise.all([run("c1", "l1"), run("c2", "l2")]);
    expect(waitingAgain()).toBe(0);
  });

  it("twins reported at once: only one of them waits", async () => {
    noAnswer("c1", "l1");
    noAnswer("c2", "l2");
    await Promise.all([run("c1", "l1"), run("c2", "l2")]);
    expect(waitingAgain()).toBe(1);
  });

  it.each(["PENDING_RETRY", "PENDING_FOLLOWUP", "PENDING_CALL_WINDOW", "NEW", "CALLING"])(
    "not while the other lead of the number is %s",
    async (other) => {
      noAnswer("c1", "l1");
      seedLead("l2", { status: other });
      seedAttempt("c2", "l2");
      await run();
      expect(statusOf("l1")).toBe("CALLED");
    },
  );

  it.each([
    ["another organisation's calls", { organizationId: "b" }],
    ["another campaign's calls", { campaignId: "camp-2" }],
    ["calls to another number", { destination: "+15550002222" }],
    ["released claims", { state: "RELEASED" }],
    ["outreach calls", { campaignId: null }],
  ])("%s don't count", async (_n, attempt) => {
    await max(1);
    noAnswer("c1", "l1");
    seedLead("l2", { status: "PENDING_RETRY" });
    seedAttempt("c2", "l2", attempt);
    await run();
    expect(statusOf("l1")).toBe("PENDING_RETRY");
  });

  it.each(["CLAIMED", "ACCEPTED", "UNKNOWN"])("a %s call to the number counts", async (state) => {
    await max(1);
    noAnswer("c1", "l1");
    seedLead("l2", { status: "SKIPPED_DUPLICATE" });
    seedAttempt("c2", "l2", { state });
    await run();
    expect(statusOf("l1")).toBe("CALLED");
  });

  it.each([{ doNotCall: true }, { status: "DO_NOT_CALL" }])("never re-arms a lead with %j", async (optOut) => {
    noAnswer("c1", "l1", {}, optOut);
    const before = statusOf("l1");
    await run();
    expect(statusOf("l1")).toBe(before);
  });

  it("a failed count re-arms nothing and does not fail the job", async () => {
    noAnswer("c1", "l1");
    db.failOnce("contactAttempt", "findMany");
    await expect(run()).resolves.toMatchObject({ ok: true });
    expect(statusOf("l1")).toBe("CALLED");
  });
});

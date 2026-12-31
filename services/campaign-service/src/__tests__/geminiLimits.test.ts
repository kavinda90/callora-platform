/**
 * CAL-174 — scorecards and coaching digests ask Gemini only after the token limit
 * and the spend cap have passed, and count the tokens. Real workers, route, shared
 * check and `recordUsage` on a fake database; billing-service and
 * notification-service are a stubbed `fetch`.
 */
import { describe, it, expect, vi, beforeAll, beforeEach, afterAll } from "vitest";
import express from "express";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { inspect } from "node:util";
import jwt from "jsonwebtoken";
import { prisma } from "@callora/shared";
import coachingRouter from "../routes/coaching.js";
import { generateDigest } from "../services/coachingAnalyzer.js";
import { coachingDigestWorker } from "../workers/coachingDigestWorker.js";
import { fairShares, scorecardWorker } from "../workers/scorecardWorker.js";

const TOKENS = 12;
const h = vi.hoisted(() => {
  process.env.NEXTAUTH_SECRET = "test-nextauth-secret-0123456789abcdef";
  process.env.NOTIFICATION_SERVICE_URL = "http://notification.test";
  process.env.COACHING_MIN_CALLS = "2";
  return { gemini: vi.fn(), billing: vi.fn(), lines: [] as unknown[], mail: null as null | (() => Response) };
});

vi.mock("../../../../shared/src/prisma/index", async () => ({
  default: (await vi.importActual<any>("../../../../tests/_helpers/fake-org-db")).fakeOrgDb(),
}));
vi.mock("@callora/shared", async () => {
  const quota = await vi.importActual<any>("../../../../shared/src/quota/index");
  const gemini = await vi.importActual<any>("../../../../shared/src/quota/gemini");
  const log = (...a: unknown[]) => void h.lines.push(a);
  return {
    ...(await vi.importActual<object>("@callora/shared")),
    prisma: (await vi.importActual<any>("../../../../tests/_helpers/fake-org-db")).fakeOrgDb(),
    isOrgBlocked: quota.isOrgBlocked,
    reserveGemini: gemini.reserveGemini,
    geminiTokens: gemini.geminiTokens,
    refusalAnswer: gemini.refusalAnswer,
    logger: { info: log, warn: log, error: log, debug: log },
    getSecret: async () => "dummy",
  };
});
vi.mock("@google/generative-ai", () => ({
  GoogleGenerativeAI: class {
    getGenerativeModel() {
      return { generateContent: h.gemini };
    }
  },
}));

// The shape of tests/_helpers/fake-org-db.ts; importing its type would leave tsc's rootDir.
type Row = Record<string, any>;
interface FakeDb {
  reset(): void;
  seed(model: string, ...rows: Row[]): void;
  rows(model: string): Row[];
  onRaw(fn: (sql: string, values: unknown[]) => unknown): void;
  after(model: string, op: string, fn: () => void): void;
  failOnce(model: string, op: string, error?: Error): void;
}
const db = prisma as unknown as FakeDb;

const DAY = 86_400_000;
const TRANSCRIPT = "Customer: PRIVATE-WORDS";

const answer = (text: string) => ({
  response: { text: () => text, usageMetadata: { totalTokenCount: TOKENS } },
});
const goodAnswer = async (input: unknown) =>
  answer(
    JSON.stringify(input).includes("sales coach")
      ? JSON.stringify({ headline: "h", summary: "s", insights: [{ kind: "ACTION_ITEM", title: "t", body: "b" }] })
      : JSON.stringify({ score: 60, pacingScore: 60, interruptionScore: 60, objectionScore: 60, confirmationScore: 60, followThroughScore: 60, critique: "c" }),
  );

const realFetch = globalThis.fetch;
const emails: string[] = [];
let lastEmail: Row = {};
/** So many of the first emails are skipped. */
let unsubscribed = 0;
let server: Server;
let url = "";

beforeAll(async () => {
  vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
    if (input.endsWith("/internal/spend-cap/check")) return h.billing(JSON.parse(String(init?.body)));
    if (input.endsWith("/internal/send-email")) {
      lastEmail = JSON.parse(String(init?.body));
      emails.push(lastEmail.to);
      if (h.mail) return h.mail();
      return Response.json(emails.length <= unsubscribed ? { ok: true, skipped: true } : { ok: true });
    }
    return realFetch(input, init);
  });
  for (const m of ["log", "warn", "error", "info"] as const) {
    vi.spyOn(console, m).mockImplementation((...a) => void h.lines.push(a));
  }
  const app = express();
  app.use(express.json());
  app.use("/api/coaching", coachingRouter);
  server = app.listen(0, "127.0.0.1");
  await new Promise<void>((r) => server.once("listening", () => r()));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/coaching/generate`;
});
afterAll(() => {
  server.close();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

beforeEach(() => {
  db.reset();
  unsubscribed = 0;
  emails.length = 0;
  h.mail = null;
  h.lines.length = 0;
  h.gemini.mockReset().mockImplementation(goodAnswer);
  h.billing.mockReset().mockImplementation(async () => Response.json({ ok: true }));
});

function seedOrg(id: string, { limit = null as number | null, used = 0 } = {}) {
  db.seed("organization", { id, status: "ACTIVE", gdprDeletedAt: null });
  db.seed("plan", { id: `plan-${id}`, maxGeminiTokensPerMonth: limit, maxPlacesPerMonth: null });
  db.seed("subscription", { id: `sub-${id}`, organizationId: id, planId: `plan-${id}`, status: "ACTIVE" });
  db.seed("user", {
    id: `u-${id}`, organizationId: id, role: "ADMIN", email: `owner@customer-${id}.test`, name: "Owner",
    tokenVersion: 0, emailVerified: true, createdAt: new Date(), organization: { status: "ACTIVE", gdprDeletedAt: null },
  });
  if (used) {
    const now = new Date();
    const periodStart = new Date(now.getFullYear(), now.getMonth(), 1);
    const periodEnd = new Date(now.getFullYear(), now.getMonth() + 1, 1);
    db.seed("usageRecord", { id: `usage-${id}`, organizationId: id, periodStart, periodEnd, aiTokens: used });
  }
}

function seedCalls(org: string, count: number, { createdAt = new Date(Date.now() - 60_000), transcript = TRANSCRIPT } = {}) {
  db.seed("lead", { id: `lead-${org}`, organizationId: org, assignedToId: `u-${org}`, businessName: "PRIVATE-NAME", status: "CALLED" });
  for (let n = 1; n <= count; n++) {
    db.seed("callLog", { id: `call-${org}-${n}`, leadId: `lead-${org}`, status: "COMPLETED", transcript, duration: 90, createdAt });
  }
}

const tokens = (org: string): number =>
  db.rows("usageRecord").find((r) => r.organizationId === org)?.aiTokens ?? 0;
const reserved = () => h.billing.mock.calls.map(([body]) => body);
const scorecardOrgs = () => db.rows("callScorecard").map((r) => r.organizationId);
const runScorecards = () => scorecardWorker({} as never);

/** Every way the check can say no, for organisation "a". */
const REFUSALS: Array<[string, () => void, { limit: number; used: number } | undefined]> = [
  ["the spend cap is reached", () => h.billing.mockImplementation(async () => new Response("{}", { status: 402 })), undefined],
  ["billing answers 500", () => h.billing.mockImplementation(async () => new Response("{}", { status: 500 })), undefined],
  ["billing is unreachable", () => h.billing.mockRejectedValue(new Error("ECONNREFUSED")), undefined],
  ["the token limit is used up", () => undefined, { limit: 100, used: 100 }],
  ["the limit can't be read", () => db.failOnce("subscription", "findUnique"), undefined],
];

describe("daily scorecards", () => {
  it("reserves once for a customer's 30 calls and counts every answer", async () => {
    seedOrg("a");
    seedCalls("a", 30);

    await expect(runScorecards()).resolves.toMatchObject({ scored: 30 });

    expect(reserved()).toEqual([{ orgId: "a", costCents: 2 }]);
    expect(tokens("a")).toBe(30 * TOKENS);
  });

  it.each(REFUSALS)("asks Gemini nothing when %s", async (_why, refuse, plan) => {
    seedOrg("a", plan);
    seedCalls("a", 3);
    refuse();

    await expect(runScorecards()).resolves.toEqual({ scored: 0, flagged: 0 });

    expect(h.gemini).not.toHaveBeenCalled();
    expect(db.rows("callScorecard")).toEqual([]);
  });

  it.each(REFUSALS)("still scores the next customer when %s for the first", async (_why, refuse, plan) => {
    seedOrg("a", plan);
    seedOrg("b");
    seedCalls("a", 3);
    seedCalls("b", 2);
    refuse();
    const all = h.billing.getMockImplementation()!;
    // Billing's refusals are for "a" only.
    h.billing.mockImplementation(async (body: Row) => (body.orgId === "a" ? all(body) : Response.json({ ok: true })));

    await expect(runScorecards()).resolves.toMatchObject({ scored: 2 });

    expect(scorecardOrgs()).toEqual(["b", "b"]);
    expect(tokens("b")).toBe(2 * TOKENS);
  });

  it("stops a customer whose limit is reached midway", async () => {
    seedOrg("a", { limit: 20, used: 0 });
    seedOrg("b");
    seedCalls("a", 5);
    seedCalls("b", 1);

    await runScorecards();

    expect(scorecardOrgs()).toEqual(["a", "a", "b"]);
    expect(h.gemini).toHaveBeenCalledTimes(3);
    expect(tokens("a")).toBe(2 * TOKENS);
  });

  it("asks nothing for a call whose later limit read fails, and goes on with the next", async () => {
    seedOrg("a");
    seedCalls("a", 3);
    h.gemini.mockImplementationOnce(async (input: unknown) => {
      db.failOnce("subscription", "findUnique");
      return goodAnswer(input);
    });

    // The second call is left out; the first and third are scored.
    await expect(runScorecards()).resolves.toMatchObject({ scored: 2 });

    expect(h.gemini).toHaveBeenCalledTimes(2);
  });

  it("counts an answer that can't be read", async () => {
    seedOrg("a");
    seedCalls("a", 1);
    h.gemini.mockImplementation(async () => answer("not JSON"));

    await runScorecards();

    expect(tokens("a")).toBe(TOKENS);
  });

  it("a busy customer leaves room for the others (CAL-182)", async () => {
    for (const org of ["a", "b", "c"]) seedOrg(org);
    seedCalls("a", 620);
    seedCalls("b", 3);
    seedCalls("c", 1);

    await expect(runScorecards()).resolves.toMatchObject({ scored: 500 });

    const of = (org: string) => scorecardOrgs().filter((o) => o === org).length;
    expect([of("a"), of("b"), of("c")]).toEqual([496, 3, 1]);
    expect(reserved().map((r: Row) => r.orgId)).toEqual(["a", "b", "c"]);
  });

  it("the newest calls come first", async () => {
    seedOrg("a");
    seedCalls("a", 505);
    for (let n = 1; n <= 5; n++) db.seed("callLog", { id: `new-${n}`, leadId: "lead-a", status: "COMPLETED", transcript: TRANSCRIPT, duration: 90, createdAt: new Date() });

    await runScorecards();

    const scored = db.rows("callScorecard").map((r) => r.callLogId);
    expect(scored).toHaveLength(500);
    expect(scored.filter((id) => id.startsWith("new-"))).toHaveLength(5);
  });

  it("calls scored before take no place of the ones that wait", async () => {
    seedOrg("a");
    seedCalls("a", 510);
    for (let n = 1; n <= 505; n++) db.seed("callScorecard", { id: `s${n}`, organizationId: "a", callLogId: `call-a-${n}`, score: 60 });

    await expect(runScorecards()).resolves.toMatchObject({ scored: 5 });
  });

  it("goes on with the next customer when one's calls can't be read", async () => {
    seedOrg("a");
    seedOrg("b");
    seedCalls("a", 1);
    seedCalls("b", 1);
    db.failOnce("callLog", "findMany");

    await runScorecards();

    expect(scorecardOrgs()).toEqual(["b"]);
  });

  it.each([
    [[600, 3, 1], 500, [496, 3, 1]],
    [[5, 5, 5], 7, [3, 2, 2]],
    [[1, 1, 1], 2, [1, 1, 0]],
    [[], 5, []],
    [[2, 0], 5, [2, 0]],
  ])("shares %j of %i as %j", (wanted, total, shares) => {
    expect(fairShares(wanted, total)).toEqual(shares);
  });

  it("reserves nothing when there is nothing to score", async () => {
    seedOrg("a");
    seedOrg("b");
    seedCalls("a", 1);
    seedCalls("b", 1, { transcript: "" });
    db.seed("callScorecard", { id: "s1", organizationId: "a", callLogId: "call-a-1", score: 60 });

    await runScorecards();

    expect(reserved()).toEqual([]);
    expect(h.gemini).not.toHaveBeenCalled();
  });

  it("logs the organisation and a code, nothing from the call", async () => {
    seedOrg("a");
    seedCalls("a", 1);
    db.failOnce("callScorecard", "upsert", Object.assign(new Error(`bad row ${TRANSCRIPT}`), { code: "P2000" }));

    await runScorecards();

    expect(inspect(h.lines, { depth: 8 })).toContain("P2000");
    expect(inspect(h.lines, { depth: 8 })).not.toContain("PRIVATE");
  });
});

const weekStart = () => {
  const d = new Date(Date.now() - (((new Date().getUTCDay() + 6) % 7) + 7) * DAY);
  d.setUTCHours(0, 0, 0, 0);
  return d;
};
/** Last week's calls of one user, enough for a digest. The team's is sent already, unless a test is about it. */
function seedCoaching(org: string, plan?: { limit: number; used: number }, calls = 2, teamSent = true) {
  seedOrg(org, plan);
  db.seed("user", { id: `colleague-${org}`, organizationId: org, role: "MEMBER", email: `colleague@customer-${org}.test`, name: "C", createdAt: new Date(), tokenVersion: 0, emailVerified: true, deletedAt: null, organization: { status: "ACTIVE", gdprDeletedAt: null } });
  if (teamSent) db.seed("coachingDigest", { id: `sent-${org}`, organizationId: org, userId: null, weekStartUtc: weekStart(), status: "EMAILED", emailedAt: new Date() });
  seedCalls(org, calls, { createdAt: new Date(weekStart().getTime() + 12 * 3_600_000) });
}
const userRows = () => db.onRaw((_sql, values) => [{ user_id: `u-${values[0]}` }]);
const digests = (org: string) => db.rows("coachingDigest").filter((r) => r.organizationId === org && r.id !== `sent-${org}`);
const runDigests = () => coachingDigestWorker({} as never);

describe("weekly coaching digest", () => {
  beforeEach(userRows);

  it("doesn't ask for people who were removed from the team (CAL-259)", async () => {
    const asked: string[] = [];
    db.onRaw((sql) => (asked.push(String(sql)), []));
    seedCoaching("a");
    await runDigests();
    expect(asked.some((sql) => /u\."deletedAt" IS NULL/.test(sql))).toBe(true);
  });

  it("counts as booked only the calls that booked a meeting themselves (CAL-230)", async () => {
    seedOrg("a");
    const createdAt = new Date(Date.now() - 60_000);
    db.seed("lead", { id: "l", organizationId: "a", assignedToId: "u-a", status: "QUALIFIED" });
    for (const [vapiCallId, organizationId, status] of [
      ["v-booked", "a", "CONFIRMED"], ["v-cancelled", "a", "CANCELED"], ["v-of-b", "b", "CONFIRMED"], ["v-none"], [null],
    ]) {
      db.seed("callLog", { id: `c-${vapiCallId}`, vapiCallId, leadId: "l", status: "COMPLETED", transcript: "", duration: 90, createdAt });
      if (organizationId) db.seed("calendarBooking", { id: `b-${vapiCallId}`, organizationId, bookedByCallId: vapiCallId, status, createdAt });
    }
    await generateDigest({ organizationId: "a", userId: "u-a", weekStart: new Date(Date.now() - 3 * DAY) });
    expect(db.rows("coachingDigest")).toMatchObject([{ callsTotal: 5, callsBooked: 1 }]);
  });

  it("reserves a cent, counts the answer and emails the user", async () => {
    seedCoaching("a");

    await runDigests();

    expect(reserved()).toEqual([{ orgId: "a", costCents: 1 }]);
    expect(tokens("a")).toBe(TOKENS);
    expect(emails).toEqual(["owner@customer-a.test"]);
    expect(h.gemini).toHaveBeenCalledTimes(1);
  });

  it.each<[string, () => Response, string, boolean]>([
    ["certainly wasn't sent", () => new Response("{}", { status: 503 }), "email_503", false],
    ["may have been sent", () => new Response("{}", { status: 502 }), "email_502", true],
    ["had no connection", () => { throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } }); }, "email_failed", false],
    ["got no answer", () => { throw new Error("down"); }, "email_failed", true],
  ])("stays open to read when its email %s, and isn't emailed twice (CAL-163)", async (_why, mail, errorMessage, maybeSent) => {
    seedCoaching("a");
    h.mail = mail;
    await runDigests();
    const digest = digests("a").find((d) => d.userId === "u-a")!;
    expect(digest).toMatchObject({ status: "READY", errorMessage });
    expect(Boolean(digest.emailedAt)).toBe(maybeSent);

    if (!maybeSent) return;
    emails.length = 0;
    h.mail = null;
    await runDigests();
    expect(emails).toEqual([]);
  });

  it("counts an answer that can't be read", async () => {
    seedCoaching("a");
    h.gemini.mockImplementation(async () => answer("not JSON"));

    await runDigests();

    expect(tokens("a")).toBe(h.gemini.mock.calls.length * TOKENS);
    expect(digests("a")[0]).toMatchObject({ status: "FAILED", errorMessage: "gemini_generation_failed" });
  });

  it.each(REFUSALS)("asks nothing and emails nothing when %s", async (_why, refuse, plan) => {
    seedCoaching("a", plan);
    refuse();

    await runDigests();

    expect(h.gemini).not.toHaveBeenCalled();
    expect(emails).toEqual([]);
    expect(digests("a")[0]).toMatchObject({ status: "FAILED", errorMessage: "ai_limit_reached" });
    expect(inspect(h.lines, { depth: 8 })).not.toContain("PRIVATE");
  });

  it.each(REFUSALS)("still serves the next customer when %s for the first", async (_why, refuse, plan) => {
    seedCoaching("a", plan);
    seedCoaching("b");
    refuse();
    const all = h.billing.getMockImplementation()!;
    h.billing.mockImplementation(async (body: Row) => (body.orgId === "a" ? all(body) : Response.json({ ok: true })));

    await runDigests();

    expect(digests("a").find((d) => d.userId === "u-a")).toMatchObject({ status: "FAILED" });
    expect(digests("b")[0]).toMatchObject({ status: "EMAILED" });
    expect(emails).toContain("owner@customer-b.test");
  });

  it("reserves nothing for too few calls", async () => {
    seedCoaching("a", undefined, 1);

    await runDigests();

    expect(reserved()).toEqual([]);
    expect(h.gemini).not.toHaveBeenCalled();
  });

  it("sends a digest that was made but never emailed", async () => {
    seedCoaching("a");
    db.seed("coachingDigest", { id: "d1", organizationId: "a", userId: "u-a", weekStartUtc: weekStart(), status: "READY", emailedAt: null });

    await runDigests();

    expect(emails).toEqual(["owner@customer-a.test"]);
  });

  it("one that wasn't sent, as the person unsubscribed, stays READY and is done for the week (CAL-217)", async () => {
    seedCoaching("a");
    unsubscribed = 1;

    await runDigests();
    await runDigests();

    expect(emails).toHaveLength(1);
    expect(h.gemini).toHaveBeenCalledTimes(1);
    expect(digests("a")).toEqual([expect.objectContaining({ status: "READY", emailedAt: expect.any(Date) })]);
  });

  it("two runs at once send each digest once (CAL-182)", async () => {
    seedCoaching("a");
    // The other run claims it after this one read it.
    db.after("coachingDigest", "findUnique", () => void prisma.coachingDigest.updateMany({ where: { userId: "u-a" }, data: { emailedAt: new Date() } }));

    await runDigests();

    expect(emails).toEqual([]);
  });

  it.each<[string, Row]>([
    ["the customer is blocked meanwhile", { status: "SUSPENDED" }],
    ["the customer is deleted meanwhile", { gdprDeletedAt: new Date() }],
  ])("isn't emailed or claimed when %s", async (_why, data) => {
    seedCoaching("a");
    h.gemini.mockImplementationOnce(async (input: unknown) => {
      await prisma.organization.update({ where: { id: "a" }, data });
      return goodAnswer(input);
    });
    await runDigests();
    expect(emails).toEqual([]);
    expect(digests("a").every((d) => !d.emailedAt)).toBe(true);
  });

  it("isn't sent when it was made anew by the other run", async () => {
    seedCoaching("a");
    db.after("coachingDigest", "findUnique", () => void prisma.coachingDigest.updateMany({ where: { userId: "u-a" }, data: { status: "PENDING" } }));
    await runDigests();
    expect(emails).toEqual([]);
  });

  it("gives the claim back even if saving that fails once", async () => {
    seedCoaching("a");
    h.mail = () => {
      db.failOnce("coachingDigest", "update");
      return new Response("{}", { status: 503 });
    };
    await runDigests();
    expect(digests("a").find((d) => d.userId === "u-a")).toMatchObject({ status: "READY", emailedAt: null });
  });

  it("is claimed before the email leaves", async () => {
    seedCoaching("a");
    let claimed: unknown;
    h.mail = () => {
      claimed = digests("a").find((d) => d.userId === "u-a")!.emailedAt;
      return Response.json({ ok: true });
    };
    await runDigests();
    h.mail = null;
    expect(claimed).toBeInstanceOf(Date);
  });

  it("a second run doesn't make or send the team's digest again", async () => {
    seedCoaching("a", undefined, 2, false);
    const run = () => coachingDigestWorker({} as never);
    await run();
    expect(emails).toHaveLength(2);
    expect(lastEmail).toMatchObject({ to: "owner@customer-a.test", data: { team: true, stats: { callsTotal: 2 } } });
    const asked = h.gemini.mock.calls.length;
    await run();
    expect(emails).toHaveLength(2);
    expect(h.gemini).toHaveBeenCalledTimes(asked);
  });

  it("the team's goes to the first admin, not to a member who was there before", async () => {
    seedCoaching("a", undefined, 2, false);
    db.seed("user", { id: "u-old", organizationId: "a", role: "MEMBER", email: "member@customer-a.test", name: "M", createdAt: new Date(0) });
    db.seed("user", { id: "u-late", organizationId: "a", role: "ADMIN", email: "second@customer-a.test", name: "S", createdAt: new Date(Date.now() + DAY) });
    await runDigests();
    expect(emails).toEqual(["owner@customer-a.test", "owner@customer-a.test"]);
    expect(lastEmail.data.team).toBe(true);
  });

  it("a one-person company gets only the team's report (CAL-318)", async () => {
    seedCoaching("a", undefined, 2, false);
    await prisma.user.deleteMany({ where: { id: "colleague-a" } });
    // Another customer's people don't count.
    db.seed("user", { id: "u-b", organizationId: "b", role: "ADMIN", email: "owner@customer-b.test", name: "B", createdAt: new Date(0) });
    await runDigests();
    expect(emails).toEqual(["owner@customer-a.test"]);
    expect(lastEmail.data.team).toBe(true);
    expect(h.gemini).toHaveBeenCalledTimes(1);
  });

  it("only admins can open the team's report (CAL-318)", async () => {
    seedCoaching("a");
    db.seed("coachingDigest", { id: "own", organizationId: "a", userId: "colleague-a", weekStartUtc: weekStart(), status: "READY" });
    db.seed("coachingDigest", { id: "owners", organizationId: "a", userId: "u-a", weekStartUtc: weekStart(), status: "READY" });
    const get = (path: string, userId: string, role: string) =>
      realFetch(url.replace("/generate", path), {
        headers: { Authorization: `Bearer ${jwt.sign({ userId, organizationId: "a", role, tokenVersion: 0 }, process.env.NEXTAUTH_SECRET!)}` },
      });
    const listed = async (userId: string, role: string) =>
      ((await (await get("/digests", userId, role)).json()) as { items: Row[] }).items.map((d) => d.id).sort();
    expect(await listed("colleague-a", "MEMBER")).toEqual(["own"]);
    expect(await listed("u-a", "ADMIN")).toEqual(["own", "owners", "sent-a"]);
    expect((await get("/digests/own", "colleague-a", "MEMBER")).status).toBe(200);
    expect((await get("/digests/owners", "colleague-a", "MEMBER")).status).toBe(403);
    expect((await get("/digests/sent-a", "colleague-a", "MEMBER")).status).toBe(403);
    expect((await get("/digests/sent-a", "u-a", "ADMIN")).status).toBe(200);
  });

  it("once a person's digest is refused by the limit, the team's isn't tried", async () => {
    seedCoaching("a", { limit: 100, used: 100 }, 2, false);
    await runDigests();
    expect(digests("a").map((d) => d.userId)).toEqual(["u-a"]);
  });

  it("doesn't generate or send an emailed digest again", async () => {
    seedCoaching("a");
    const emailedAt = new Date();
    db.seed("coachingDigest", { id: "d1", organizationId: "a", userId: "u-a", weekStartUtc: weekStart(), status: "EMAILED", emailedAt });

    await runDigests();

    expect(reserved()).toEqual([]);
    expect(h.gemini).not.toHaveBeenCalled();
    expect(emails).toEqual([]);
    expect(digests("a")).toEqual([expect.objectContaining({ id: "d1", status: "EMAILED", emailedAt })]);
  });
});

describe("POST /api/coaching/generate", () => {
  const generate = (body: Row = { userId: "u-a" }, role = "ADMIN") => {
    const token = jwt.sign({ userId: "u-a", organizationId: "a", role, tokenVersion: 0 }, process.env.NEXTAUTH_SECRET!);
    return realFetch(url, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  };

  it.each([
    [429, "quota_exceeded", REFUSALS[3]],
    [429, "spend_cap_exceeded", REFUSALS[0]],
    [503, "spend_cap_check_failed", REFUSALS[1]],
  ] as const)("answers %i %s with the reason", async (status, error, [, refuse, plan]) => {
    seedCoaching("a", plan);
    refuse();

    const res = await generate();

    expect(res.status).toBe(status);
    await expect(res.json()).resolves.toEqual({ error, explanation: expect.any(String) });
    expect(h.gemini).not.toHaveBeenCalled();
  });

  it.each([
    ["READY", "a refusal", () => h.billing.mockImplementation(async () => new Response("{}", { status: 402 }))],
    ["EMAILED", "a refusal", () => h.billing.mockImplementation(async () => new Response("{}", { status: 402 }))],
    ["EMAILED", "a failed request", () => h.gemini.mockRejectedValue(new Error("boom"))],
    ["EMAILED", "an answer without a headline", () => h.gemini.mockImplementation(async () => answer(JSON.stringify({ summary: "s", insights: [{ kind: "STRENGTH", title: "t", body: "b" }] })))],
    ["EMAILED", "an insight of an unknown kind", () => h.gemini.mockImplementation(async () => answer(JSON.stringify({ headline: "h", summary: "s", insights: [{ kind: "OTHER", title: "t", body: "b" }] })))],
    ["EMAILED", "its calls went to someone else", () => prisma.lead.update({ where: { id: "lead-a" }, data: { assignedToId: "u-b" } })],
  ] as const)("keeps a %s digest readable after %s", async (status, _what, fail) => {
    seedCoaching("a", undefined, 2, false);
    db.seed("coachingDigest", { id: "d1", organizationId: "a", userId: "u-a", weekStartUtc: weekStart(), status, headline: "old" });
    db.seed("coachingInsight", { id: "i1", digestId: "d1" });
    await fail();

    await generate();

    expect(digests("a")).toEqual([expect.objectContaining({ id: "d1", status, headline: "old" })]);
    expect(db.rows("coachingInsight").map((i) => i.id)).toEqual(["i1"]);
  });

  it("a finished digest of another week or user doesn't hide a refusal", async () => {
    seedCoaching("a", undefined, 2, false);
    const other = { organizationId: "a", status: "READY" };
    db.seed("coachingDigest", { ...other, id: "d1", userId: "u-a", weekStartUtc: new Date(0) });
    db.seed("coachingDigest", { ...other, id: "d2", userId: "u-z", weekStartUtc: weekStart() });
    REFUSALS[0][1]();

    await generate();

    expect(digests("a").find((d) => d.id !== "d1" && d.id !== "d2")).toMatchObject({ status: "FAILED" });
  });

  it("makes the team's digest once a week, without an email (CAL-085)", async () => {
    seedCoaching("a", undefined, 2, false);
    const weeks = [weekStart(), weekStart(), new Date(0)];
    for (const weekStartUtc of weeks) await generateDigest({ organizationId: "a", userId: null, weekStart: weekStartUtc });
    const made = digests("a");
    expect(made).toHaveLength(2);
    expect(made.every((d) => d.userId === null)).toBe(true);
    expect(emails).toEqual([]);
  });

  it("an admin gets the team's digest, a member their own", async () => {
    seedCoaching("a", undefined, 2, false);
    const made = async (role: "ADMIN" | "MEMBER") => {
      await prisma.user.update({ where: { id: "u-a" }, data: { role } });
      const res = await generate({ userId: null }, role);
      expect(await res.json()).toMatchObject({ status: "READY" });
      return digests("a").at(-1)!.userId;
    };
    expect(await made("ADMIN")).toBeNull();
    expect(await made("MEMBER")).toBe("u-a");
  });

  it("any moment of a week means that week; a future one is refused", async () => {
    seedCoaching("a", undefined, 2, false);
    for (const hours of [0, 5, 167]) {
      await generate({ userId: null, weekStartUtc: new Date(weekStart().getTime() + hours * 3_600_000).toISOString() });
    }
    expect(digests("a").map((d) => d.weekStartUtc)).toEqual([weekStart()]);
    const res = await generate({ userId: null, weekStartUtc: new Date(Date.now() + 7 * 24 * 3_600_000).toISOString() });
    expect(res.status).toBe(400);
    expect(digests("a")).toHaveLength(1);
  });

  it("generates when the check passes", async () => {
    seedCoaching("a", undefined, 2, false);

    const res = await generate();

    await expect(res.json()).resolves.toMatchObject({ status: "READY" });
    expect(reserved()).toEqual([{ orgId: "a", costCents: 1 }]);
    expect(tokens("a")).toBe(TOKENS);
    expect(emails).toEqual([]);
  });
});

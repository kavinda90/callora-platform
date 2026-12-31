/**
 * CAL-037 — POST /internal/qualify asks Gemini only after the token limit and the
 * spend cap have passed, records the tokens, and keeps the lead's status unless
 * qualification may set it. Real route, shared check, Gemini service and
 * `recordUsage` on a fake database; billing-service is a stubbed `fetch`.
 */
import { describe, it, expect, vi, beforeAll, beforeEach, afterAll } from "vitest";
import express from "express";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { inspect } from "node:util";
import { prisma } from "@callora/shared";
import internalRouter from "../routes/internal.js";

const TOKENS = 12;
const h = vi.hoisted(() => ({
  gemini: vi.fn(),
  billing: vi.fn(),
  lines: [] as unknown[],
}));

vi.mock("../../../../shared/src/prisma/index", async () => ({
  default: (await vi.importActual<any>("../../../../tests/_helpers/fake-org-db")).fakeOrgDb(),
}));
// The shared check logs through this.
vi.mock("../../../../shared/src/observability/logger", () => {
  const log = (...a: unknown[]) => void h.lines.push(a);
  return { logger: { info: log, warn: log, error: log, debug: log } };
});
vi.mock("@callora/shared", async () => {
  const gemini = await vi.importActual<any>("../../../../shared/src/quota/gemini");
  const quota = await vi.importActual<any>("../../../../shared/src/quota/index");
  const log = (...a: unknown[]) => void h.lines.push(a);
  return {
    ...(await vi.importActual<object>("@callora/shared")),
    prisma: (await vi.importActual<any>("../../../../tests/_helpers/fake-org-db")).fakeOrgDb(),
    isOrgClosed: quota.isOrgClosed,
    meterAndCharge: quota.meterAndCharge,
    recordUsage: quota.recordUsage,
    QuotaExceededError: quota.QuotaExceededError,
    reserveGemini: gemini.reserveGemini,
    refusalAnswer: gemini.refusalAnswer,
    geminiTokens: gemini.geminiTokens,
    logger: { info: log, warn: log, error: log, debug: log },
    getSecret: async () => "dummy",
    timeVendorCall: (_v: string, _o: string, fn: () => unknown) => fn(),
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
  writes: string[];
  reset(): void;
  seed(model: string, ...rows: Row[]): void;
  rows(model: string): Row[];
  row(model: string, id: string): Row | undefined;
  snapshot(): Record<string, Row[]>;
  failOnce(model: string, op: string, error?: Error): void;
  after(model: string, op: string, run: () => void): void;
  onRaw(fn: (sql: string, values: unknown[]) => unknown): void;
}
const db = prisma as unknown as FakeDb;

const TRANSCRIPT = "Customer: PRIVATE-WORDS";
const BUSINESS = "PRIVATE-NAME Plumbing";
const PHONE = "+14155550123";

const realFetch = globalThis.fetch;
let server: Server;
let url = "";

beforeAll(async () => {
  vi.stubGlobal("fetch", (input: string, init?: RequestInit) =>
    input.endsWith("/internal/spend-cap/check") ? h.billing(input, init) : realFetch(input, init),
  );
  for (const m of ["log", "warn", "error", "info"] as const) {
    vi.spyOn(console, m).mockImplementation((...a) => void h.lines.push(a));
  }
  const app = express();
  app.use(express.json());
  app.use("/internal", internalRouter);
  server = app.listen(0, "127.0.0.1");
  await new Promise<void>((r) => server.once("listening", () => r()));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/internal/qualify`;
});
afterAll(() => {
  server.closeAllConnections();
  server.close();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const now = new Date();
const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);
const monthEnd = new Date(now.getFullYear(), now.getMonth() + 1, 1);

function seedOrg(org: string, { limit = 1000 as number | null, used = 0, subscribed = true, status = "ACTIVE" } = {}) {
  db.seed("plan", { id: `plan-${org}`, maxGeminiTokensPerMonth: limit });
  db.seed("organization", { id: org, gdprDeletedAt: null, status });
  if (subscribed) db.seed("subscription", { id: `sub-${org}`, organizationId: org, planId: `plan-${org}` });
  db.seed("usageRecord", {
    id: `usage-${org}`,
    organizationId: org,
    periodStart: monthStart,
    periodEnd: monthEnd,
    aiTokens: used,
  });
}

function seedLead(org: string, status = "CALLED", interestScore = 0) {
  db.seed("lead", {
    id: `lead-${org}`,
    organizationId: org,
    businessName: BUSINESS,
    phone: PHONE,
    status,
    interestScore,
    notes: "the customer's own",
    doNotCall: false,
    contactId: null,
  });
}

const answer = (score: number, qualified: boolean) => ({
  response: {
    text: () =>
      JSON.stringify({
        sentiment: "POSITIVE",
        interestScore: score,
        summary: "keen",
        nextSteps: "call",
        isQualified: qualified,
      }),
    usageMetadata: { totalTokenCount: TOKENS },
  },
});

beforeEach(() => {
  db.reset();
  h.lines.length = 0;
  h.gemini.mockReset().mockResolvedValue(answer(9, true));
  h.billing.mockReset().mockImplementation(async () => new Response('{"ok":true}'));
});

async function qualify(body: Row = {}) {
  const res = await realFetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ leadId: "lead-a", organizationId: "a", transcript: TRANSCRIPT, ...body }),
  });
  return { status: res.status, body: (await res.json()) as Row };
}

const lead = () => db.row("lead", "lead-a");
const tokens = (org = "a") => db.row("usageRecord", `usage-${org}`)?.aiTokens;

function expectNothingPrivateLogged() {
  const logged = inspect(h.lines, { depth: 8 });
  for (const value of ["PRIVATE-WORDS", "PRIVATE-NAME", PHONE]) expect(logged).not.toContain(value);
}

async function expectRefused(status: number, body: Row) {
  const before = db.snapshot();

  expect(await qualify()).toMatchObject({ status, body });

  expect(h.gemini).not.toHaveBeenCalled();
  expect(db.snapshot()).toEqual(before);
  expectNothingPrivateLogged();
}

describe("token limit", () => {
  it("no subscription: 429, no request, no reservation", async () => {
    seedOrg("a", { subscribed: false });
    seedLead("a");
    await expectRefused(429, { error: "quota_exceeded" });
    expect(h.billing).not.toHaveBeenCalled();
  });

  it.each([1000, 1001])("%i of 1000 used: 429, no request, no reservation", async (used) => {
    seedOrg("a", { used });
    seedLead("a");
    await expectRefused(429, { error: "quota_exceeded", kind: "GEMINI_TOKEN", current: used, limit: 1000 });
    expect(h.billing).not.toHaveBeenCalled();
  });

  it("just under: the request that passes the limit is recorded, and the next one refused", async () => {
    seedOrg("a", { used: 999 });
    seedLead("a");

    expect((await qualify()).status).toBe(200);
    expect(tokens()).toBe(999 + TOKENS);
    expect(lead()).toMatchObject({ status: "QUALIFIED", interestScore: 9, notes: "the customer's own" });

    expect((await qualify()).status).toBe(429);
    expect(h.gemini).toHaveBeenCalledTimes(1);
    expect(h.billing).toHaveBeenCalledTimes(1);
  });

  it("no limit on the plan: allowed and recorded", async () => {
    seedOrg("a", { limit: null, used: 5_000_000 });
    seedLead("a");
    expect((await qualify()).status).toBe(200);
    expect(tokens()).toBe(5_000_000 + TOKENS);
  });

  it("another organisation's usage doesn't count, in either direction", async () => {
    seedOrg("b", { used: 5000 });
    seedOrg("a", { used: 10 });
    seedLead("a");
    expect((await qualify()).status).toBe(200);
    expect([tokens("a"), tokens("b")]).toEqual([10 + TOKENS, 5000]);
  });

  it("a blocked answer's tokens are recorded", async () => {
    seedOrg("a");
    seedLead("a");
    const blocked = answer(0, false);
    blocked.response.text = () => {
      throw new Error("blocked: SAFETY");
    };
    h.gemini.mockResolvedValue(blocked);
    expect((await qualify()).status).toBe(500);
    expect(tokens()).toBe(TOKENS);
  });

  it("last month's usage doesn't count", async () => {
    seedOrg("a", { used: 0 });
    db.seed("usageRecord", {
      id: "usage-old",
      organizationId: "a",
      periodStart: new Date(now.getFullYear(), now.getMonth() - 1, 1),
      periodEnd: monthStart,
      aiTokens: 5000,
    });
    seedLead("a");
    expect((await qualify()).status).toBe(200);
  });

  it("an overdue organisation's finished call is still qualified", async () => {
    seedOrg("a", { status: "PAST_DUE" });
    seedLead("a");
    expect((await qualify()).status).toBe(200);
    expect(h.gemini).toHaveBeenCalledTimes(1);
  });
});

describe("spend cap", () => {
  beforeEach(() => {
    seedOrg("a");
    seedLead("a");
  });

  it("reserves 1 cent for the lead's organisation, with a time limit, before the request", async () => {
    expect((await qualify()).status).toBe(200);

    expect(h.billing).toHaveBeenCalledTimes(1);
    const [, init] = h.billing.mock.calls[0];
    expect(JSON.parse(init.body)).toEqual({ orgId: "a", costCents: 1 });
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(h.billing.mock.invocationCallOrder[0]).toBeLessThan(h.gemini.mock.invocationCallOrder[0]);
  });

  it("refused (402): 429, no request", async () => {
    h.billing.mockResolvedValue(new Response('{"error":"spend_cap_exceeded"}', { status: 402 }));
    await expectRefused(429, { error: "spend_cap_exceeded" });
  });

  it.each([400, 404, 500, 503])("billing answers %i: 503, no request", async (status) => {
    h.billing.mockResolvedValue(new Response("{}", { status }));
    await expectRefused(503, { error: "spend_cap_check_failed" });
  });

  it.each(["TimeoutError", "TypeError"])("no answer (%s): 503, no request", async (name) => {
    h.billing.mockRejectedValue(Object.assign(new Error("fetch failed"), { name }));
    await expectRefused(503, { error: "spend_cap_check_failed" });
  });
});

describe("before and after the request", () => {
  beforeEach(() => {
    seedOrg("a");
    seedLead("a");
  });

  it.each([
    ["lead", "findFirst"],
    ["organization", "findUnique"],
    ["subscription", "findUnique"],
    ["usageRecord", "findFirst"],
  ])("a failed %s.%s: 503, no request, no write", async (model, op) => {
    db.failOnce(model, op);
    await expectRefused(503, { error: "qualification_unavailable" });
  });

  it("a failed usage write keeps the result and is reported", async () => {
    db.failOnce("usageRecord", "update");

    expect((await qualify()).status).toBe(200);

    expect(lead()).toMatchObject({ status: "QUALIFIED", notes: "the customer's own" });
    expect(inspect(h.lines, { depth: 8 })).toContain("not recorded");
    expectNothingPrivateLogged();
  });

  it("a failed write of the result is not a 503: the request was made", async () => {
    db.failOnce("lead", "updateMany");
    expect((await qualify()).status).toBe(500);
    expect(h.gemini).toHaveBeenCalledTimes(1);
    expect(tokens()).toBe(TOKENS);
  });

  it("a failed write's text is not logged", async () => {
    db.failOnce("lead", "updateMany", new Error('invalid value: notes "PRIVATE-WORDS"'));
    h.gemini.mockResolvedValue({
      response: { text: () => '{"interestScore":9,"summary":"PRIVATE-WORDS","isQualified":true}' },
    });
    await qualify();
    expectNothingPrivateLogged();
  });

  it("another organisation's lead: 404, neither usage nor cap touched", async () => {
    seedOrg("b");
    seedLead("b");
    const before = db.snapshot();

    expect((await qualify({ leadId: "lead-b" })).status).toBe(404);

    expect(h.gemini).not.toHaveBeenCalled();
    expect(h.billing).not.toHaveBeenCalled();
    expect(db.snapshot()).toEqual(before);
  });

  it.each([{ organizationId: { not: "" } }, { leadId: { not: "" } }])(
    "a query filter instead of an id is 400: %o",
    async (body) => {
      expect((await qualify(body)).status).toBe(400);
      expect(h.gemini).not.toHaveBeenCalled();
      expect(db.writes).toEqual([]);
    },
  );
});

describe("lead status", () => {
  beforeEach(() => seedOrg("a"));

  it.each(["CALLED", "QUALIFIED", "DISQUALIFIED", "FAILED"])("%s is set to the verdict", async (status) => {
    seedLead("a", status);
    h.gemini.mockResolvedValue(answer(2, false));

    expect((await qualify()).body.status).toBe("CALLED");

    expect(lead()).toMatchObject({ status: "CALLED", interestScore: 2, notes: "the customer's own" });
  });

  it.each([
    "DO_NOT_CALL",
    "CALLING",
    "CALL_UNKNOWN",
    "NEW",
    "PENDING_RETRY",
    "PENDING_FOLLOWUP",
    "PENDING_CALL_WINDOW",
    "SKIPPED_DNC",
    "SKIPPED_NO_CONSENT",
    "A_STATUS_ADDED_LATER",
  ])("%s stays; the score is written, the notes are the customer's", async (status) => {
    seedLead("a", status);

    expect(await qualify()).toEqual({ status: 200, body: { interestScore: 9, summary: "keen", status: "QUALIFIED" } });

    expect(lead()).toMatchObject({ status, interestScore: 9, notes: "the customer's own" });
  });

  // Above 60 an email would go out that nobody has approved (CAL-177).
  it.each([[80, 10], [60, 10], [0, 1], [-5, 1], [7.4, 7], ["8", 8]])("a score of %s is kept as %s", async (given, kept) => {
    seedLead("a");
    h.gemini.mockResolvedValue(answer(given as number, true));
    expect((await qualify()).body.interestScore).toBe(kept);
    expect(lead()?.interestScore).toBe(kept);
  });

  it.each([null, "high", undefined])("a score of %s is refused, and the lead isn't changed", async (given) => {
    seedLead("a");
    h.gemini.mockResolvedValue(answer(given as unknown as number, true));
    expect((await qualify()).status).toBeGreaterThanOrEqual(500);
    expect(lead()).toMatchObject({ status: "CALLED", interestScore: 0 });
  });

  it("a status set while Gemini answers stays", async () => {
    seedLead("a");
    h.gemini.mockImplementation(async () => {
      await prisma.lead.update({ where: { id: "lead-a" }, data: { status: "DO_NOT_CALL" } });
      return answer(9, true);
    });

    expect((await qualify()).status).toBe(200);

    expect(lead()?.status).toBe("DO_NOT_CALL");
  });
});

describe("a call older than another talk (CAL-224)", () => {
  const at = (minutes: number) => new Date(Date.UTC(2026, 11, 1, 10, minutes));
  const seedCall = (id: string, minutes: number, extra: Row = {}) =>
    db.seed("callLog", { id, leadId: "lead-a", status: "COMPLETED", transcript: "Customer: hello", createdAt: at(minutes), ...extra });

  beforeEach(() => {
    seedOrg("a");
    seedLead("a", "QUALIFIED", 8);
    seedCall("old", 0);
    h.gemini.mockResolvedValue(answer(2, false));
  });

  it("leaves the lead's score and status, and still answers with its own summary", async () => {
    seedCall("new", 5);
    expect(await qualify({ callLogId: "old" })).toMatchObject({ status: 200, body: { interestScore: 2, summary: "keen", status: "CALLED" } });
    expect(db.rows("lead")[0]).toMatchObject({ interestScore: 8, status: "QUALIFIED" });
  });

  it.each([
    ["nobody answered", { status: "NO_ANSWER", transcript: null }],
    ["still running", { status: "IN_PROGRESS", transcript: null }],
    ["without words", { transcript: "" }],
    ["of another lead", { leadId: "lead-b" }],
  ])("writes when the newer call was %s", async (_what, extra) => {
    seedCall("new", 5, extra);
    await qualify({ callLogId: "old" });
    expect(db.rows("lead")[0].interestScore).toBe(2);
  });

  it.each(["new", "unknown", undefined, { gt: "" }])("writes for the newest call, or when the call isn't known (%j)", async (callLogId) => {
    seedCall("new", 5);
    await qualify({ callLogId });
    expect(db.rows("lead")[0].interestScore).toBe(2);
  });

  it("a newer talk that ends while Gemini answers wins", async () => {
    h.gemini.mockImplementation(async () => {
      seedCall("new", 5);
      return answer(2, false);
    });
    await qualify({ callLogId: "old" });
    expect(db.rows("lead")[0].interestScore).toBe(8);
  });
});

describe("a qualified lead becomes a contact (CAL-281)", () => {
  const contacts = () => db.rows("contact");
  const set = (data: Row) => (prisma as any).lead.update({ where: { id: "lead-a" }, data });
  beforeEach(() => seedOrg("a"));

  it("makes one contact with the lead's details, and links the lead", async () => {
    seedLead("a");
    expect((await qualify()).status).toBe(200);
    expect(contacts()).toEqual([expect.objectContaining({ organizationId: "a", businessName: BUSINESS, phone: PHONE })]);
    expect(lead()).toMatchObject({ status: "QUALIFIED", contactId: contacts()[0].id });
    // Judged again: nothing is added.
    await qualify();
    expect(contacts()).toHaveLength(1);
    expectNothingPrivateLogged();
  });

  it.each([PHONE, "4155550123", "14155550123", "(415) 555-0123"])("links the contact that has the number as %s, and doesn't change it", async (phone) => {
    seedLead("a");
    const theirs = { id: "c1", organizationId: "a", businessName: "Their name", phone, deletedAt: null };
    db.seed("contact", theirs);
    await qualify();
    expect(contacts()).toEqual([expect.objectContaining(theirs)]);
    expect(lead()?.contactId).toBe("c1");
  });

  it("never links another customer's contact", async () => {
    seedLead("a");
    db.seed("contact", { id: "b1", organizationId: "b", businessName: "B", phone: PHONE, deletedAt: null });
    await qualify();
    expect(contacts()).toHaveLength(2);
    expect(lead()?.contactId).not.toBe("b1");
    expect(contacts().find((c) => c.id === lead()?.contactId)?.organizationId).toBe("a");
  });

  it("keeps a link that is already there", async () => {
    seedLead("a");
    await set({ contactId: "mine" });
    await qualify();
    expect(contacts()).toEqual([]);
    expect(lead()?.contactId).toBe("mine");
  });

  it.each([
    ["isn't qualified", () => void h.gemini.mockResolvedValue(answer(2, false))],
    ["asked not to be called", () => set({ status: "DO_NOT_CALL" })],
    ["has just opted out", () => db.after("lead", "updateMany", () => db.after("lead", "updateMany", () => void set({ doNotCall: true })))],
    ["has no readable number", () => set({ phone: "ask for Bob" })],
    ["is a demo call", () => { db.seed("campaign", { id: "demo", organizationId: "a", name: "__DEMO__" }); return set({ campaignId: "demo" }); }],
  ])("makes none for a lead that %s", async (_why, prepare) => {
    seedLead("a");
    await prepare();
    expect((await qualify()).status).toBe(200);
    expect(contacts()).toEqual([]);
    expect(lead()?.contactId ?? null).toBeNull();
  });

  it("another request adds the contact at the same moment: it is linked", async () => {
    seedLead("a");
    db.after("contact", "findMany", () => db.seed("contact", { id: "c2", organizationId: "a", businessName: "x", phone: PHONE, deletedAt: null }));
    db.failOnce("contact", "create", Object.assign(new Error(`Unique ${PHONE}`), { code: "P2002" }));
    await qualify();
    expect(contacts()).toHaveLength(1);
    expect(lead()?.contactId).toBe("c2");
  });

  it("someone who opts out, or a link made, while the contact is made: the lead isn't linked", async () => {
    for (const [change, contactId] of [[{ doNotCall: true }, null], [{ contactId: "mine" }, "mine"]] as const) {
      db.reset();
      seedOrg("a");
      seedLead("a");
      db.after("contact", "create", () => void set(change));
      await qualify();
      expect(lead()?.contactId ?? null).toBe(contactId);
    }
  });

  it("the organisation is deleted while Gemini answers: no contact is made", async () => {
    seedLead("a");
    db.after("contact", "findMany", () => void (prisma as any).organization.update({ where: { id: "a" }, data: { gdprDeletedAt: new Date() } }));
    await qualify();
    expect(contacts()).toEqual([]);
  });

  it("a failure keeps the verdict and logs nothing private", async () => {
    seedLead("a");
    db.failOnce("contact", "create", new Error(`failed for ${BUSINESS} ${PHONE}`));
    expect(await qualify()).toMatchObject({ status: 200, body: { status: "QUALIFIED" } });
    expect(lead()?.status).toBe("QUALIFIED");
    expect(contacts()).toEqual([]);
    expectNothingPrivateLogged();
  });

  describe("a meeting booked in the first call gets its deal (CAL-230)", () => {
    const START = new Date("2027-01-05T10:00:00.000Z");
    const book = (id: string, over: Row = {}) =>
      db.seed("calendarBooking", { id, organizationId: "a", leadId: "lead-a", dealId: null, contactId: null, status: "CONFIRMED", startAt: START, notes: "PRIVATE-WORDS", ...over });
    beforeEach(() =>
      db.onRaw((sql, [id]) => (sql.includes('"gdprDeletedAt" IS NULL FOR SHARE') ? db.rows("organization").filter((o) => o.id === id && !o.gdprDeletedAt) : [])),
    );

    it("once, linked to the contact and the booking", async () => {
      seedLead("a");
      book("bk");
      await qualify();
      const [deal] = db.rows("deal");
      expect(deal).toMatchObject({ organizationId: "a", contactId: contacts()[0].id, title: `AI booked — ${BUSINESS}`, stage: "QUALIFIED" });
      expect(deal.notes).toContain(START.toISOString());
      expect(db.row("calendarBooking", "bk")).toMatchObject({ dealId: deal.id, contactId: contacts()[0].id });
      await qualify();
      expect(db.rows("deal")).toHaveLength(1);
      expectNothingPrivateLogged();
    });

    it.each([
      ["is cancelled", { status: "CANCELED" }],
      ["has a deal", { dealId: "d0" }],
      ["is another lead's", { leadId: "lead-x" }],
      ["is another customer's", { organizationId: "b" }],
    ])("none for one that %s", async (_why, over) => {
      seedLead("a");
      book("bk", over);
      await qualify();
      expect(lead()?.contactId).toBeTruthy();
      expect(db.rows("deal")).toEqual([]);
    });

    it("another request makes the deal at the same moment: not a second one", async () => {
      seedLead("a");
      book("bk");
      db.after("calendarBooking", "findMany", () => void (prisma as any).calendarBooking.update({ where: { id: "bk" }, data: { dealId: "d1" } }));
      await qualify();
      expect(db.rows("deal")).toEqual([]);
      expect(db.row("calendarBooking", "bk")?.dealId).toBe("d1");
    });

    it("the organisation is deleted meanwhile: no deal", async () => {
      seedLead("a");
      book("bk");
      db.after("calendarBooking", "findMany", () => void (prisma as any).organization.update({ where: { id: "a" }, data: { gdprDeletedAt: new Date() } }));
      await qualify();
      expect(db.rows("deal")).toEqual([]);
    });

    it("someone who opts out just before the link: no deal", async () => {
      seedLead("a");
      book("bk");
      db.after("contact", "create", () => void set({ doNotCall: true }));
      await qualify();
      expect(contacts()).toHaveLength(1);
      expect(db.rows("deal")).toEqual([]);
    });

    it("a failure keeps the verdict and the contact, and only that booking has no deal", async () => {
      seedLead("a");
      book("bk");
      book("bk2");
      db.failOnce("deal", "create", new Error(`failed for ${BUSINESS}`));
      expect((await qualify()).status).toBe(200);
      expect(lead()).toMatchObject({ status: "QUALIFIED", contactId: contacts()[0].id });
      expect(db.row("calendarBooking", "bk")?.dealId ?? null).toBeNull();
      expect(db.rows("deal").map((d) => d.id)).toEqual([db.row("calendarBooking", "bk2")?.dealId]);
      expect(inspect(h.lines, { depth: 9 })).toContain("booked meeting has no deal");
      expectNothingPrivateLogged();
    });
  });
});

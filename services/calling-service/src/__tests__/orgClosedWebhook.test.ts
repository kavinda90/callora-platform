/**
 * CAL-070 tests 2 and 5: live-call tools and the Vapi webhook, with a real
 * signature. For an organisation that is being deleted, no tool acts and no
 * words are stored, but a spoken opt-out is still obeyed.
 */
import { describe, it, expect, vi, beforeAll, beforeEach, afterAll, afterEach } from "vitest";

const pending = vi.hoisted(() => {
  process.env.VAPI_WEBHOOK_SECRET = "closed-org-webhook-secret";
  return [] as Promise<unknown>[];
});

vi.mock("@callora/shared", async () => (await import("./helpers/closedOrg")).sharedMock());
vi.mock("../../../../shared/src/prisma/index.ts", async () => {
  const { db } = await import("./helpers/closedOrg");
  return { default: db.prisma, prisma: db.prisma };
});
vi.mock("axios", async () => ({ default: (await import("./helpers/closedOrg")).axiosMock }));
vi.mock("@google/generative-ai", async () => (await import("./helpers/closedOrg")).geminiMock());
// Off for launch (transcriptSearch.test.ts); the code behind it stays tested.
vi.mock("../lib/transcriptSearch.js", () => ({ TRANSCRIPT_SEARCH_ENABLED: true }));
vi.mock("../config.js", () => ({ getServiceSecret: async () => "test-key" }));
const queueAdd = vi.hoisted(() => vi.fn(async () => ({})));
vi.mock("../lib/queue.js", () => ({ callQueue: { add: queueAdd }, redisConnection: {} }));
// The route doesn't wait for the turn handler; keep its promise so the test can.
vi.mock("../services/callSignals.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../services/callSignals")>();
  return {
    ...real,
    handleTranscriptTurn: (ev: Parameters<typeof real.handleTranscriptTurn>[0]) => {
      const p = real.handleTranscriptTurn(ev);
      pending.push(p.catch(() => undefined));
      return p;
    },
  };
});

import {
  db, vendor, ORG, LEAD_PHONE,
  resetWorld, mark, failOrgLookup, logText, serve, axiosMock,
} from "./helpers/closedOrg";
import webhookRouter from "../routes/webhook.js";
import { findOptOut } from "../compliance/optOut.js";

let app: Awaited<ReturnType<typeof serve>>;
beforeAll(async () => {
  app = await serve((a) => a.use("/api/vapi", webhookRouter));
});
afterAll(() => app.close());

beforeEach(() => {
  pending.length = 0;
  queueAdd.mockClear();
  resetWorld();
  db.seed("callLog", { id: "cl-1", vapiCallId: "call-1", leadId: "lead-1", status: "IN_PROGRESS", duration: 0, summary: null });
});
afterEach(() => vi.restoreAllMocks());

/** Lets the route's fire-and-forget work finish. */
async function settle() {
  await Promise.all(pending);
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
}

// ---------------------------------------------------------------------------
// Live-call tools
// ---------------------------------------------------------------------------

const tool = (name: string, args: unknown) =>
  app.webhook({ type: "tool-calls", call: { id: "call-1" }, toolCalls: [{ id: "t1", function: { name, arguments: args } }] });

function seedToolData() {
  for (let weekday = 1; weekday <= 7; weekday++) {
    db.seed("availabilityRule", {
      id: `rule-${weekday}`, organizationId: ORG, active: true, weekday,
      startTime: "09:00", endTime: "17:00", slotMinutes: 30, minLeadMinutes: 0, timezone: "UTC",
    });
  }
  db.seed("pricingItem", { id: "p1", organizationId: ORG, active: true, sku: "STARTER", name: "Starter", tags: [], priceCents: 9900, currency: "USD" });
  db.seed("escalationRoute", { id: "e1", organizationId: ORG, active: true, priority: 1, weekdays: [], phoneE164: "+14155550777", label: "Sam" });
}

const TOOLS: [string, Record<string, unknown>, string[], string[]][] = [
  // name, args, writes the control must make, vendor requests the control must make
  ["check_calendar_availability", {}, ["callToolEvent.create"], []],
  ["book_meeting", { startIso: "2027-01-05T10:00:00.000Z" }, ["task.create", "deal.create", "calendarBooking.create", "callToolEvent.create"], ["/internal/ghl/push/booking"]],
  ["lookup_pricing", { query: "starter" }, ["callToolEvent.create"], []],
  ["escalate_to_human", { reason: "asked" }, ["callToolEvent.create"], []],
  ["log_fact", { field: "note", value: "WORDS-fact" }, ["note.create", "callToolEvent.create"], []],
  ["find_similar_calls", { query: "WORDS-query" }, ["callToolEvent.create"], ["gemini.embedContent"]],
];

describe.each(TOOLS)("live-call tool %s", (name, args, writes, requests) => {
  beforeEach(seedToolData);

  it("marked: refuses, writes nothing and makes no request", async () => {
    mark();
    const res = await tool(name, args);
    await settle();
    expect(res.status).toBe(200);
    const result = res.body.result;
    expect(result.ok === false || result.slots?.length === 0 || result.items?.length === 0 || result.snippets?.length === 0).toBe(true);
    expect(result.transferTo).toBeUndefined();
    expect(db.writes).toEqual([]);
    expect(vendor).toEqual([]);
  });

  it("control: not marked, the tool acts", async () => {
    const res = await tool(name, args);
    await settle();
    expect(res.body.result.ok).not.toBe(false);
    expect(db.written()).toEqual(expect.arrayContaining(writes));
    for (const request of requests) expect(vendor.join("\n")).toContain(request);
    if (name === "escalate_to_human") expect(res.body.result.transferTo).toBe("+14155550777");
    if (name === "lookup_pricing") expect(res.body.result.items).toHaveLength(1);
    if (name === "check_calendar_availability") expect(res.body.result.slots.length).toBeGreaterThan(0);
  });

  it("a failed organisation lookup: the tool does not act", async () => {
    failOrgLookup();
    const res = await tool(name, args);
    await settle();
    expect(res.status).toBe(500);
    expect(db.writes).toEqual([]);
    expect(vendor).toEqual([]);
    expect(logText()).not.toContain("WORDS");
  });
});

// ---------------------------------------------------------------------------
// Live transcript: spoken opt-out
// ---------------------------------------------------------------------------

const EVENT_PHONE = "+14155558888";
const STOP = "Please stop calling me WORDS-stop";
const END_CALL = "axios.post https://api.vapi.ai/call/call-1/control";

async function say(text: string, extra: Record<string, unknown> = {}) {
  const res = await app.webhook({ type: "transcript", role: "user", transcript: text, call: { id: "call-1" }, ...extra });
  await settle();
  return res;
}
const dnc = () => db.table("dncEntry").map((r) => r.phoneE164);
const lead = () => db.row("lead", "lead-1");

describe("spoken opt-out for a marked organisation", () => {
  beforeEach(() => mark());

  it("ends the call, lists the number and the lead, and stores no words", async () => {
    await say(STOP);
    expect(vendor).toEqual([END_CALL]);
    expect(dnc()).toEqual([LEAD_PHONE]);
    expect(lead().doNotCall).toBe(true);
    expect(db.table("callSignal")).toEqual([]);
    expect(JSON.stringify(db.writes)).not.toContain("WORDS");
  });

  it.each([
    ["message.customer", { customer: { number: EVENT_PHONE } }],
    ["message.call.customer", { call: { id: "call-1", customer: { number: EVENT_PHONE } } }],
  ])("phone already erased: lists the number from the signed event (%s)", async (_where, extra) => {
    lead().phone = null;
    await say(STOP, extra);
    expect(vendor).toEqual([END_CALL]);
    expect(dnc()).toEqual([EVENT_PHONE]);
    await expect(findOptOut(db.prisma, EVENT_PHONE, "org-other")).resolves.not.toBeNull();
  });

  const BAD_NUMBERS: [string, Record<string, unknown>][] = [
    ["no number", {}],
    ["no plus sign", { customer: { number: "14155558888" } }],
    ["letters", { customer: { number: "+1415555abcd" } }],
    ["too short", { customer: { number: "+1234567" } }],
    ["too long", { customer: { number: "+1234567890123456" } }],
    ["trailing text", { customer: { number: `${EVENT_PHONE} x` } }],
    ["not a string", { customer: { number: { e164: EVENT_PHONE } } }],
    ["an array", { customer: { number: [EVENT_PHONE] } }],
  ];

  it.each(BAD_NUMBERS)("phone erased and %s: still ends the call and lists nothing bogus", async (_name, extra) => {
    lead().phone = null;
    const res = await say(STOP, extra);
    expect(res.status).toBe(200);
    expect(vendor).toEqual([END_CALL]);
    expect(dnc()).toEqual([]);
    expect(lead().doNotCall).toBe(true);
  });

  it.each(BAD_NUMBERS)("phone present and %s: the lead's number is listed", async (_name, extra) => {
    await say(STOP, extra);
    expect(vendor).toEqual([END_CALL]);
    expect(dnc()).toEqual([LEAD_PHONE]);
  });

  it.each(["I'm too expensive to afford WORDS-a", "we use salesforce WORDS-b", "this is bad, terrible, a scam WORDS-c"])(
    "any other turn stores nothing: %s",
    async (text) => {
      await say(text);
      expect(db.writes).toEqual([]);
      expect(vendor).toEqual([]);
    }
  );
});

describe("spoken opt-out controls and failures", () => {
  it("control: not marked, the words are stored with the signal", async () => {
    await say(STOP);
    expect(vendor).toEqual([END_CALL]);
    expect(dnc()).toEqual([LEAD_PHONE]);
    expect(db.table("callSignal")[0].snippet).toContain("WORDS-stop");
  });

  it.each(["I'm too expensive to afford WORDS-a", "we use salesforce WORDS-b", "this is bad, terrible, a scam WORDS-c"])(
    "control: not marked, this turn is stored: %s",
    async (text) => {
      await say(text);
      expect(db.written()).toContain("callSignal.create");
    }
  );

  // CAL-097: the signed event's number is saved for every organisation.
  it("control: not marked, the event's number is listed when the lead has none", async () => {
    lead().phone = null;
    await say(STOP, { customer: { number: EVENT_PHONE } });
    expect(vendor).toEqual([END_CALL]);
    expect(dnc()).toEqual([EVENT_PHONE]);
  });

  it("organisation lookup fails: still ends the call, lists the number, stores no words", async () => {
    failOrgLookup();
    await say(STOP);
    expect(vendor).toEqual([END_CALL]);
    expect(dnc()).toEqual([LEAD_PHONE]);
    expect(db.table("callSignal")).toEqual([]);
  });

  it("lookup fails and the phone is gone: the event's number is listed", async () => {
    failOrgLookup();
    lead().phone = null;
    await say(STOP, { customer: { number: EVENT_PHONE } });
    expect(vendor).toEqual([END_CALL]);
    expect(dnc()).toEqual([EVENT_PHONE]);
  });

  it.each([
    ["the lead's phone", LEAD_PHONE, {}],
    ["the event's number", EVENT_PHONE, { customer: { number: EVENT_PHONE } }],
  ])("a failed do-not-call save and end-call request log no number, words or vendor text (%s)", async (_n, phone, extra) => {
    mark();
    if (phone === EVENT_PHONE) lead().phone = null;
    db.failures.set("dncEntry.upsert", new Error(`Invalid invocation: phoneE164: "${phone}"`));
    axiosMock.post.mockRejectedValue(
      Object.assign(new Error("Request failed with status code 500"), {
        response: { status: 500, data: { message: `VENDOR-TEXT ${phone}` } },
      })
    );
    await say(STOP, extra);
    expect(logText()).toContain("appendToDnc failed");
    expect(logText()).toContain("endVapiCall failed");
    expect(logText()).not.toContain(phone.slice(1));
    expect(logText()).not.toContain("VENDOR-TEXT");
    expect(logText()).not.toContain("WORDS");
  });
});

// ---------------------------------------------------------------------------
// End of call
// ---------------------------------------------------------------------------

const endOfCall = () =>
  app.webhook({
    type: "end-of-call-report",
    call: { id: "call-1" },
    endedReason: "voicemail",
    durationSeconds: 42,
    transcript: `AI: Hello WORDS-transcript ${"x".repeat(300)}\nUser: not interested`,
    artifact: { transcript: "WORDS-artifact" },
    analysis: { summary: "WORDS-summary booked a meeting" },
    customer: { number: EVENT_PHONE },
    cost: 0.12,
    costBreakdown: { llmPromptTokens: 11, llmCompletionTokens: 7 },
  });

describe("end-of-call report", () => {
  beforeEach(() => {
    db.row("callLog", "cl-1").summary = "__outreach_recipient__:r1";
  });

  it("marked: stores status, duration and cost only, and starts nothing", async () => {
    mark();
    const res = await endOfCall();
    await settle();
    expect(res.status).toBe(200);
    expect(db.written()).toEqual(["callLog.update"]);
    expect(db.row("callLog", "cl-1")).toMatchObject({
      status: "VOICEMAIL", duration: 42, cost: 0.12, vapiCostCents: 12, geminiTokensIn: 11, geminiTokensOut: 7,
    });
    expect(db.row("callLog", "cl-1")).not.toHaveProperty("transcript");
    expect(JSON.stringify(db.writes)).not.toContain("WORDS");
    expect(vendor).toEqual([]);
    expect(queueAdd).not.toHaveBeenCalled();
    expect(logText()).not.toContain("WORDS");
  });

  it("control: not marked, the words are stored and the follow-ups start", async () => {
    await endOfCall();
    await settle();
    expect(db.row("callLog", "cl-1").transcript).toContain("WORDS-transcript");
    expect(db.row("callLog", "cl-1").summary).toContain("WORDS-summary");
    expect(vendor.join("\n")).toContain("/internal/ghl/push/call-log");
    expect(vendor.join("\n")).toContain("/internal/outreach/call-result");
    expect(vendor).toContain("gemini.embedContent");
    expect(queueAdd).toHaveBeenCalledTimes(1);
    expect(db.written()).toContain("callSignal.create"); // talk-ratio alert
  });

  it.each([
    ["User: not interested", false, "NOT_INTERESTED"],
    ["User: I'm interested", false, "INTERESTED"],
    ["User: Tuesday at ten", true, "BOOKED"],
    ["User: who is this?", false, "OTHER"],
    ["User: Tuesday at ten", "CANCELED", "OTHER"],
  ])("tells outreach the result: %s, booking %s: %s", async (transcript, booked, disposition) => {
    const sent: string[] = [];
    const real = globalThis.fetch;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      if (String(url).includes("/call-result")) sent.push(JSON.parse(String(init?.body)).disposition);
      return real(url, init);
    });
    // Another call's booking, and another organisation's, are not this one's.
    db.seed("calendarBooking", { id: "b0", organizationId: ORG, bookedByCallId: "call-0", status: "CONFIRMED" });
    db.seed("calendarBooking", { id: "b1", organizationId: "org-other", bookedByCallId: "call-1", status: "CONFIRMED" });
    if (booked) db.seed("calendarBooking", { id: "b2", organizationId: ORG, bookedByCallId: "call-1", status: booked === true ? "CONFIRMED" : booked });
    await app.webhook({ type: "end-of-call-report", call: { id: "call-1" }, durationSeconds: 5, transcript: `AI: Shall we book a demo?\n${transcript}` });
    await settle();
    expect(sent).toEqual([disposition]);
  });

  it("a failed organisation lookup answers 500 (Vapi retries) and stores nothing", async () => {
    failOrgLookup();
    const res = await endOfCall();
    await settle();
    expect(res.status).toBe(500);
    expect(db.writes).toEqual([]);
    expect(vendor).toEqual([]);
    expect(queueAdd).not.toHaveBeenCalled();
    expect(logText()).not.toContain("WORDS");
  });

  it("a bad signature is still refused for a marked organisation", async () => {
    mark();
    const res = await app.post("/api/vapi/webhook", { message: { type: "transcript", role: "user", transcript: STOP, call: { id: "call-1" } } }, { "x-vapi-signature": "00".repeat(32) });
    await settle();
    expect(res.status).toBe(401);
    expect(db.writes).toEqual([]);
    expect(vendor).toEqual([]);
  });
});

// CAL-093: a demo call's record exists during the call, so the webhook sees it.
describe("a demo call", () => {
  const asDemo = () => {
    db.seed("campaign", { id: "camp-demo", organizationId: ORG, name: "__DEMO__" });
    db.row("lead", "lead-1").campaignId = "camp-demo";
  };
  const end = () =>
    app.webhook({ type: "end-of-call-report", call: { id: "call-1" }, transcript: "AI: Hi", summary: "S", endedReason: "customer-did-not-answer" });

  it("ends without a follow-up job, a push or an embedding", async () => {
    asDemo();
    expect((await end()).status).toBe(200);
    await settle();
    expect(db.table("callLog")[0]).toMatchObject({ status: "NO_ANSWER", transcript: "AI: Hi" });
    expect(queueAdd).not.toHaveBeenCalled();
    expect(vendor).toEqual([]);
  });

  it("control: another call gets its follow-up job", async () => {
    await end();
    await settle();
    expect(queueAdd).toHaveBeenCalledOnce();
  });

  it.each(TOOLS)("tool %s does nothing", async (name, args) => {
    seedToolData();
    asDemo();
    await tool(name, args);
    await settle();
    expect(db.writes).toEqual([]);
    expect(vendor).toEqual([]);
  });

  it("still obeys a spoken opt-out", async () => {
    asDemo();
    await app.webhook({ type: "transcript", role: "user", transcript: "stop calling me", call: { id: "call-1" } });
    await settle();
    expect(await findOptOut(db.prisma, LEAD_PHONE, ORG)).not.toBeNull();
  });
});

describe("a spoken opt-out on a call that isn't saved yet", () => {
  const say = (text: string) =>
    app.webhook({ type: "transcript", role: "user", transcript: text, call: { id: "call-new", customer: { number: "+14155550188" } } });

  it("reaches the list from the signed event and ends the call", async () => {
    await say("please stop calling me");
    await settle();
    expect(await findOptOut(db.prisma, "+14155550188", ORG)).not.toBeNull();
    expect(vendor).toEqual([expect.stringContaining("/call/call-new/control")]);
    expect(logText()).not.toContain("+14155550188");
  });

  it("control: other words do nothing", async () => {
    await say("sounds good");
    await settle();
    expect(db.writes).toEqual([]);
    expect(vendor).toEqual([]);
  });
});

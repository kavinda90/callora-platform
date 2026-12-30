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

const reportError = vi.hoisted(() => vi.fn());
vi.mock("@callora/shared", async () => ({ ...(await (await import("./helpers/closedOrg")).sharedMock()), reportError }));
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
  db.seed("callLog", { id: "cl-1", vapiCallId: "call-1", leadId: "lead-1", status: "IN_PROGRESS", duration: 0, summary: null, createdAt: new Date() });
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

const tool = async (name: string, args: unknown) => {
  const res = await app.webhook({ type: "tool-calls", call: { id: "call-1" }, toolCallList: [{ id: "t1", function: { name, arguments: args } }] });
  // Vapi matches the answer by id and takes it as text.
  const answer = res.body.results?.[0];
  if (answer) expect(answer).toMatchObject({ name, toolCallId: "t1", result: expect.any(String) });
  return { status: res.status, result: answer && JSON.parse(answer.result) };
};

function seedToolData() {
  db.seed("user", { id: "user-1", organizationId: ORG, createdAt: new Date() });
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
  ["book_meeting", { startIso: "2027-01-05T10:00:00.000Z" }, ["calendarBooking.create", "task.create", "deal.create", "calendarBooking.update", "callToolEvent.create"], ["/internal/ghl/push/booking"]],
  ["lookup_pricing", { query: "starter" }, ["callToolEvent.create"], []],
  ["request_call_back", { reason: "WORDS-asked" }, ["task.create", "callToolEvent.create"], []],
  ["escalate_to_human", { reason: "WORDS-asked" }, ["task.create", "callToolEvent.create"], []],
  ["log_fact", { field: "note", value: "WORDS-fact" }, ["note.create", "callToolEvent.create"], []],
  ["find_similar_calls", { query: "WORDS-query" }, ["callToolEvent.create"], ["gemini.embedContent"]],
];

describe("book_meeting for a lead with an old link to another customer's contact (CAL-120)", () => {
  it.each([["its own", ORG, "contact-1", 1], ["another customer's", "org-other", null, 0]])("%s contact", async (_whose, owner, contactId, deals) => {
    seedToolData();
    db.table("contact")[0].organizationId = owner;
    expect((await tool("book_meeting", { startIso: "2027-01-05T10:00:00.000Z" })).result.ok).toBe(true);
    await settle();
    expect(db.table("task").map((t) => t.contactId)).toEqual([contactId]);
    expect(db.table("calendarBooking").map((b) => b.contactId ?? null)).toEqual([contactId]);
    expect(db.table("deal")).toHaveLength(deals);
  });
});

describe("what the AI sends to a tool is its own text (CAL-043)", () => {
  beforeEach(seedToolData);
  const startIso = "2027-01-05T10:00:00.000Z";

  it("a meeting is booked although a note or a name is no text", async () => {
    const res = await tool("book_meeting", { startIso, notes: { bring: "slides" }, name: { first: "Jo" }, email: 5 });
    expect(res.result.ok).toBe(true);
    expect(db.table("calendarBooking")[0].notes ?? null).toBeNull();
  });

  it.each([
    ["book_meeting", { startIso: { at: startIso } }],
    ["book_meeting", [startIso]],
    ["lookup_pricing", { sku: 5, query: [{ x: 1 }] }],
    ["check_calendar_availability", { date: ["2027-01-05"] }],
    ["log_fact", { field: { a: 1 }, value: { b: 2 } }],
    ["request_call_back", { reason: { a: 1 } }],
    ["find_similar_calls", { query: ["x"], outcome: "BEST", topK: "many" }],
  ])("%s with %j: answered, not 500", async (name, args) => {
    const res = await tool(name, args);
    expect(res.status).toBe(200);
    expect(JSON.stringify([db.table("note"), db.table("task")])).not.toContain("[object");
  });

  it("a fact sent as a list is noted as text", async () => {
    expect((await tool("log_fact", { field: "budget", value: ["5,000", 10] })).result.ok).toBe(true);
    expect(db.table("note").map((n) => n.content)).toEqual(["[mid-call] budget: 5,000, 10"]);
  });

  it.each([{}, { value: " " }, { value: { a: 1 } }, { value: [] }])("a fact without text (%j): nothing is saved, and the AI isn't told that it was", async (value) => {
    expect((await tool("log_fact", { field: "budget", ...value })).result.ok).toBe(false);
    expect(db.table("note")).toEqual([]);
  });

  it("no half emoji is left where a text is cut", async () => {
    await tool("book_meeting", { startIso, notes: `${"c".repeat(999)}🎉` });
    expect(db.table("calendarBooking")[0].notes).toBe("c".repeat(999));
  });

  it("text is cut at 1,000 characters and loses what the database can't store", async () => {
    await tool("book_meeting", { startIso, notes: `a\0b${"c".repeat(2_000)}` });
    expect(db.table("calendarBooking")[0].notes).toBe(`ab${"c".repeat(998)}`);
  });

  it("one tool that fails doesn't take the other's answer with it", async () => {
    db.failures.set("pricingItem.findMany", new Error("MARKER down"));
    const ask = (id: string, name: string, args: unknown) => ({ id, function: { name, arguments: args } });
    const { status, body } = await app.webhook({
      type: "tool-calls", call: { id: "call-1" },
      toolCallList: [ask("t1", "lookup_pricing", { query: "starter" }), ask("t2", "book_meeting", { startIso })],
    });
    db.failures.clear();
    expect(status).toBe(200);
    expect(body.results.map((x: { toolCallId: string; result: string }) => [x.toolCallId, JSON.parse(x.result).ok])).toEqual([["t1", false], ["t2", true]]);
    expect(JSON.stringify(body)).not.toContain("MARKER");
  });
});

describe.each(TOOLS)("live-call tool %s", (name, args, writes, requests) => {
  beforeEach(seedToolData);

  it("marked: refuses, writes nothing and makes no request", async () => {
    mark();
    const res = await tool(name, args);
    await settle();
    expect(res.status).toBe(200);
    const result = res.result;
    expect(result.ok === false || result.slots?.length === 0 || result.items?.length === 0 || result.snippets?.length === 0).toBe(true);
    expect(result.transferTo).toBeUndefined();
    expect(db.writes).toEqual([]);
    expect(vendor).toEqual([]);
  });

  it("control: not marked, the tool acts", async () => {
    const res = await tool(name, args);
    await settle();
    expect(res.result.ok).not.toBe(false);
    expect(db.written()).toEqual(expect.arrayContaining(writes));
    for (const request of requests) expect(vendor.join("\n")).toContain(request);
    expect(res.result.transferTo).toBeUndefined();
    if (name === "lookup_pricing") expect(res.result.items).toHaveLength(1);
    if (name === "check_calendar_availability") expect(res.result.slots.length).toBeGreaterThan(0);
  });

  it("a failed organisation lookup: the tool does not act", async () => {
    failOrgLookup();
    const res = await tool(name, args);
    await settle();
    // The AI is told, so that it doesn't claim the opposite.
    expect(res).toEqual({ status: 200, result: { ok: false, message: expect.stringContaining("couldn't be done") } });
    expect(db.writes).toEqual([]);
    expect(vendor).toEqual([]);
    expect(logText()).not.toContain("WORDS");
  });
});

// ---------------------------------------------------------------------------
// Live transcript: spoken opt-out
// ---------------------------------------------------------------------------

const EVENT_PHONE = "+14155558888";
const CONTROL = "https://ws.aws-us-west-2.vapi.ai/call-1/control";
const STOP = "Please stop calling me WORDS-stop";
const END_CALL = `axios.post ${CONTROL}`;

async function say(text: string, { call, ...extra }: Record<string, any> = {}) {
  const res = await app.webhook({
    type: 'transcript[transcriptType="final"]', transcriptType: "final", role: "user", transcript: text,
    call: { id: "call-1", monitor: { controlUrl: CONTROL }, ...call }, ...extra,
  });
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

describe("ending the call (CAL-096)", () => {
  it("sends no key and follows no redirect", async () => {
    await say(STOP);
    expect(axiosMock.post).toHaveBeenCalledWith(CONTROL, { type: "end-call" }, { timeout: 5000, maxRedirects: 0 });
  });

  it.each([
    undefined, 5, "nonsense", "http://ws.vapi.ai/x/control", "https://vapi.ai.evil.test/control",
    "https://evilvapi.ai/control", "https://ws.vapi.ai:8443/control", "https://u:p@ws.vapi.ai/control", "https://10.0.0.1/control",
  ])("an event with the address %s: asks Vapi for the call's own", async (controlUrl) => {
    axiosMock.get.mockResolvedValue({ data: { monitor: { controlUrl: CONTROL } } });
    await say(STOP, { call: { monitor: { controlUrl } } });
    expect(axiosMock.get.mock.calls[0][0]).toBe("https://api.vapi.ai/call/call-1");
    expect(axiosMock.post.mock.calls.map((c: unknown[]) => c[0])).toEqual([CONTROL]);
  });

  it("no address anywhere: the opt-out is still saved", async () => {
    await say(STOP, { call: { monitor: {} } });
    expect(axiosMock.post).not.toHaveBeenCalled();
    expect(dnc()).toEqual([LEAD_PHONE]);
  });

  it.each(["This is Ann. Don't text our number again, press 2", "To opt out of recording, press 2", "You've reached the clinic. If this is an emergency, don't text", "Pour ne plus recevoir d'appels, faites le 2",
    "Vous êtes bien chez Tremblay, laissez un message après le bip", "Pour être retiré de notre liste, pesez le 2", "Pour ne plus être appelé, appuyez sur l'étoile"])(
    "a recorded menu does nothing: %s",
    async (words) => {
      await say(words);
      expect(axiosMock.post).not.toHaveBeenCalled();
      expect(dnc()).toEqual([]);
      expect(lead().doNotCall).toBe(false);
    },
  );

  it.each([
    "Please don't call me again and don't leave a message", "Stop calling and don't leave a message", "Take us off your list and don't leave a message",
    "Ne m’appelez plus, et ne laissez pas de message", "Arrêtez de m'appeler",
    "Vous êtes bien gentil mais enlevez mon nom de la liste", "Vous avez joint une résidence privée, cessez vos appels", "Vous avez joint Marc. Stop calling here", "Vous avez joint Marc, no me llame más",
    "Ma boîte vocale est pleine de vos messages, enlevez mon nom de la liste", "Arrêtez vos appels et laissez un message", "Please leave a message, ne m'appelez plus",
  ])("a person who mentions a message is no recording: %s", async (words) => {
    await say(words);
    expect(axiosMock.post).toHaveBeenCalledTimes(1);
    expect(dnc()).toEqual([LEAD_PHONE]);
  });

  it("half a sentence is not acted on", async () => {
    await say(STOP, { transcriptType: "partial" });
    expect(db.writes).toEqual([]);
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

describe("they ask for a person (CAL-286)", () => {
  beforeEach(seedToolData);
  const ask = () => tool("request_call_back", { reason: "Wants a price for ten seats" });

  it("one open task for the team, also when Vapi asks twice, and no transfer", async () => {
    for (let i = 0; i < 2; i++) {
      const { result } = await ask();
      expect(result).toMatchObject({ ok: true, message: expect.stringContaining("will call them back") });
    }
    expect(db.table("task")).toHaveLength(1);
    expect(db.table("task")[0]).toMatchObject({
      organizationId: ORG, leadId: "lead-1", title: expect.stringMatching(/^Call back: /),
      description: expect.stringMatching(/Phone: .+\n.*ten seats$/), dueDate: expect.any(Date),
    });
    await tool("request_call_back", { reason: "Only in the morning" });
    expect(db.table("task")).toHaveLength(1);
    expect(db.table("task")[0].description).toMatch(/ten seats\nOnly in the morning$/);
  });

  it("a demo call makes no task and no promise", async () => {
    db.row("campaign", "camp-1").name = "__DEMO__";
    expect((await ask()).result.ok).toBe(false);
    expect(db.table("task")).toHaveLength(0);
  });

  it("someone who has refused calls is promised none (CAL-309)", async () => {
    await tool("do_not_call", {});
    const { result } = await ask();
    expect(result).toMatchObject({ ok: false, message: expect.stringContaining("don't promise a call back") });
    expect(db.table("task")).toHaveLength(0);
  });

  it("another customer's contact isn't linked", async () => {
    db.table("contact")[0].organizationId = "org-other";
    expect((await ask()).result.ok).toBe(true);
    expect(db.table("task")[0].contactId).toBeNull();
  });

  describe("Vapi's request didn't reach us: the call's result makes the task (CAL-301)", () => {
    const end = (args: unknown = '{"reason":"Wants a price for ten seats"}') => app.webhook({
      type: "end-of-call-report", call: { id: "call-1" }, endedReason: "assistant-ended-call",
      artifact: {
        transcript: "AI: Hello\nUser: Hi there",
        messages: [{ role: "tool_calls", toolCalls: [{ type: "function", function: { name: "request_call_back", arguments: args } }] }],
      },
    });
    const events = () => db.table("callToolEvent").filter((e) => e.toolName === "request_call_back");

    it("once, however often the report comes", async () => {
      await end();
      await end();
      expect(db.table("task")).toHaveLength(1);
      expect(db.table("task")[0]).toMatchObject({ organizationId: ORG, leadId: "lead-1", description: expect.stringMatching(/ten seats$/) });
      expect(events()).toHaveLength(1);
    });

    it.each([["an object", { reason: "Object" }, /Object$/], ["unreadable", "{", /\d$/], ["nothing", null, /\d$/]])(
      "arguments as %s", async (_what, args, description) => {
        await end(args);
        expect(db.table("task")[0].description).toMatch(description);
      });

    it("not again when the team has ticked it off before the report", async () => {
      await ask();
      db.table("task")[0].completed = true;
      await end();
      expect(db.table("task")).toHaveLength(1);
    });

    it("the request failed during the call: the result makes up for it", async () => {
      db.failures.set("task.create", new Error("down"));
      await ask();
      db.failures.clear();
      await end();
      expect(db.table("task")).toHaveLength(1);
    });

    it("not for a demo, or for someone who doesn't want to be called", async () => {
      db.row("campaign", "camp-1").name = "__DEMO__";
      await end();
      db.row("campaign", "camp-1").name = "Spring";
      lead().doNotCall = true;
      await end();
      expect(db.table("task")).toHaveLength(0);
    });

    it("can't be saved: the report still counts", async () => {
      db.failures.set("task.create", new Error("down"));
      expect((await end()).status).toBe(200);
      expect(events()).toEqual([]);
    });
  });

  it("no task, no promise", async () => {
    db.failures.set("task.create", new Error("down"));
    const { result } = await ask();
    expect(result.ok).toBe(false);
    expect(result.message).not.toContain("will call");
  });
});

describe("the AI's do-not-call tool (CAL-285)", () => {
  beforeEach(seedToolData);
  const marked = { doNotCall: true, status: "DO_NOT_CALL", doNotCallReason: "hard_stop:ai_opt_out" };

  it.each([["an open", false], ["a closing", true]])("marks the lead for this customer only: %s organisation", async (_what, closed) => {
    if (closed) mark();
    expect((await tool("do_not_call", {})).result.ok).toBe(true);
    await settle();
    expect(lead()).toMatchObject(marked);
    expect(dnc()).toEqual([]);
    expect(db.table("callToolEvent").map((e) => e.toolName)).toEqual(closed ? [] : ["do_not_call"]);
  });

  it("acts for a demo call too", async () => {
    db.row("campaign", "camp-1").name = "__DEMO__";
    expect((await tool("do_not_call", {})).result.ok).toBe(true);
    expect(lead()).toMatchObject(marked);
  });

  it("no call log yet: marks the attempt's lead; no record at all: blocks nobody during the call", async () => {
    const ask = async (id: string) => (await app.webhook({
      type: "tool-calls", call: { id }, customer: { number: EVENT_PHONE },
      toolCallList: [{ id: "t", function: { name: "do_not_call", arguments: "{}" } }],
    })).status;
    expect(await ask("call-nobody-knows")).toBe(200);
    expect(lead().doNotCall).toBe(false);
    expect(dnc()).toEqual([]);
    db.seed("contactAttempt", { id: "a-9", organizationId: ORG, leadId: "lead-1", vendorId: "call-new", channel: "CALL", destination: LEAD_PHONE });
    expect(await ask("call-new")).toBe(200);
    expect(lead()).toMatchObject(marked);
    expect(dnc()).toEqual([]);
  });

  it("can't be saved: says so, and the finished call saves it", async () => {
    db.failures.set("lead.updateMany", new Error("down"));
    const res = await tool("do_not_call", {});
    expect(res.status).toBe(200);
    expect(res.result.ok).toBe(false);
    expect(lead().doNotCall).toBe(false);
    db.failures.clear();
    const used = [{ role: "tool_calls", toolCalls: [{ type: "function", function: { name: "do_not_call", arguments: "{}" } }] }];
    const end = (messages: unknown) => app.webhook({
      type: "end-of-call-report", call: { id: "call-1" }, endedReason: "assistant-ended-call",
      artifact: { transcript: "AI: Hello\nUser: Laat me met rust", messages },
    });
    expect((await end([{ role: "bot", message: "Hello" }])).status).toBe(200);
    expect(lead().doNotCall).toBe(false);
    expect((await end(used)).status).toBe(200);
    expect(lead()).toMatchObject(marked);
    expect(dnc()).toEqual([]);
  });
});

describe("an opt-out in the final transcript (CAL-096)", () => {
  const report = (words: string, extra: Record<string, unknown> = {}) =>
    app.webhook({
      type: "end-of-call-report", call: { id: "call-1" }, endedReason: "customer-ended-call",
      startedAt: "2026-12-26T10:00:00.000Z", endedAt: "2026-12-26T10:01:30.400Z",
      artifact: { transcript: `AI: Hello\nUser: ${words}` }, customer: { number: EVENT_PHONE }, ...extra,
    });

  it("a voicemail greeting, a menu or only the summary: this customer's lead is marked, the shared list is not touched", async () => {
    for (const [words, extra] of [
      ["To opt out of recording, press 2", {}],
      ["don't text this number", { endedReason: "voicemail" }],
      ["Hello", { analysis: { summary: "The person asked not to be called again." } }],
    ] as const) {
      Object.assign(lead(), { doNotCall: false, status: "CALLED" });
      expect((await report(words, extra)).status).toBe(200);
      expect(lead(), words).toMatchObject({ doNotCall: true, status: "DO_NOT_CALL" });
      expect(dnc(), words).toEqual([]);
    }
  });

  it("no call log yet: an unclear sentence marks the attempt's lead only", async () => {
    db.seed("contactAttempt", { id: "a-2", organizationId: ORG, leadId: "lead-1", vendorId: "call-new", channel: "CALL", destination: LEAD_PHONE });
    await report("We don't email quotes, we mail them", { call: { id: "call-new" } });
    expect(lead().doNotCall).toBe(true);
    expect(dnc()).toEqual([]);
  });

  it("a person after a menu: listed", async () => {
    await report("Press 1 for sales\nUser: please stop calling me");
    expect(dnc()).toContain(LEAD_PHONE);
  });

  it("in French: listed (CAL-266)", async () => {
    await report("Bonjour. Enlevez-moi de votre liste, s'il vous plaît.");
    expect(dnc()).toContain(LEAD_PHONE);
    expect(lead()).toMatchObject({ doNotCall: true, status: "DO_NOT_CALL" });
  });

  it("the number is gone from the lead and the report: the attempt's, then Vapi's", async () => {
    lead().phone = null;
    db.seed("contactAttempt", { id: "a-1", organizationId: ORG, vendorId: "call-1", channel: "CALL", destination: "+14155550166" });
    await report("stop calling me", { customer: undefined });
    expect(dnc()).toEqual(["+14155550166"]);
    axiosMock.get.mockResolvedValue({ data: { customer: { number: "+14155550177" } } });
    await report("stop calling me", { customer: undefined, call: { id: "call-unknown" } });
    expect(dnc()).toContain("+14155550177");
  });

  it("a deleted customer's claim has lost its number: Vapi's is listed (CAL-291)", async () => {
    lead().phone = null;
    db.seed("contactAttempt", { id: "a-1", organizationId: ORG, vendorId: "call-1", channel: "CALL", destination: "" });
    axiosMock.get.mockResolvedValue({ data: { customer: { number: "+14155550177" } } });
    await report("stop calling me", { customer: undefined });
    expect(dnc()).toEqual(["+14155550177"]);
  });

  it.each(["without one", "with an error"])("no number anywhere, Vapi answers %s: 500 and a reported error", async (how) => {
    lead().phone = null;
    reportError.mockClear();
    if (how === "without one") axiosMock.get.mockResolvedValue({ data: {} });
    else axiosMock.get.mockRejectedValue(new Error("down"));
    expect((await report("stop calling me", { customer: undefined })).status).toBe(500);
    expect(reportError).toHaveBeenCalledWith("job", "calling-service", expect.objectContaining({ name: "OptOutNotSavedError" }));
    expect(queueAdd).not.toHaveBeenCalled();
  });

  it("a question whether it is a robot blocks nobody (CAL-296)", async () => {
    expect((await report("Are you a robot? Are you AI?")).status).toBe(200);
    await settle();
    expect(dnc()).toEqual([]);
    expect(lead().doNotCall).toBe(false);
  });

  it("marks only the lead of the call's own organisation", async () => {
    await report("stop calling me");
    const write = db.writes.find((w: any) => w.model === "lead" && w.op === "updateMany") as any;
    expect(write.args.where).toMatchObject({ id: "lead-1", organizationId: ORG });
  });

  it.each(["customer-ended-call", "customer-did-not-answer"])("%s: listed and marked", async (endedReason) => {
    expect((await report("take my number off your list", { endedReason })).status).toBe(200);
    await settle();
    expect(dnc().sort()).toEqual([LEAD_PHONE, EVENT_PHONE].sort());
    expect(lead()).toMatchObject({ doNotCall: true, status: "DO_NOT_CALL", doNotCallReason: "hard_stop:opt_out" });
  });

  it("before the follow-up is queued; if it can't be saved: 500 and nothing else", async () => {
    db.failures.set("dncEntry.upsert", new Error("down"));
    expect((await report("don't call me again")).status).toBe(500);
    await settle();
    expect(queueAdd).not.toHaveBeenCalled();
    expect(vendor).toEqual([]);
    expect(db.row("callLog", "cl-1").status).toBe("IN_PROGRESS");
    expect(lead().doNotCall).toBe(true);
  });

  it("the lead can't be marked: 500, nothing queued", async () => {
    db.failures.set("lead.updateMany", new Error("down"));
    expect((await report("don't call me again")).status).toBe(500);
    expect(queueAdd).not.toHaveBeenCalled();
  });

  it("one marked during the call keeps its reason", async () => {
    Object.assign(lead(), { doNotCall: true, status: "DO_NOT_CALL", doNotCallReason: "hard_stop:hostile" });
    await report("remove me");
    expect(lead().doNotCallReason).toBe("hard_stop:hostile");
  });

  it("a closed organisation, and a call we don't know: listed too, no words kept", async () => {
    mark();
    await report("WORDS-x please stop calling me");
    expect(dnc()).toContain(LEAD_PHONE);
    expect(JSON.stringify(db.writes)).not.toContain("WORDS");
    db.table("dncEntry").length = 0;
    await report("please stop calling me", { call: { id: "call-unknown" } });
    expect(dnc()).toEqual([EVENT_PHONE]);
  });

  it("our assistant's own words, and any other call: nothing listed", async () => {
    await report("Sure", { artifact: { transcript: "AI: I can remove me from the list, stop calling me\nUser: Sure" } });
    await report("I'm interested, call me tomorrow");
    expect(dnc()).toEqual([]);
    expect(lead().doNotCall).toBe(false);
  });

  it("the length comes from the start and the end", async () => {
    await report("Hello");
    expect(db.row("callLog", "cl-1")).toMatchObject({ duration: 90, status: "COMPLETED" });
  });

  it("a report of 1.9 MB is read", async () => {
    expect((await report("Hello", { artifact: { transcript: "User: hi", messages: "x".repeat(1_900_000) } })).status).toBe(200);
  });
});

describe("a booking during the call", () => {
  const book = (startIso: string) => tool("book_meeting", { startIso });

  it("asked twice: the same booking again; another time: refused", async () => {
    seedToolData();
    const first = await book("2027-01-05T10:00:00.000Z");
    const again = await book("2027-01-05T10:00:00.000Z");
    expect(again.result).toMatchObject({ ok: true, bookingId: first.result.bookingId });
    expect((await book("2027-01-05T11:00:00.000Z")).result.ok).toBe(false);
    expect(db.table("calendarBooking")).toHaveLength(1);
    expect(db.table("task")).toHaveLength(1);
    const steps = db.writes.map((w: any) => (w.model === "$raw" ? String(w.args[0]) : `${w.model}.${w.op}`));
    expect(steps.findIndex((s: string) => s.includes("pg_advisory_xact_lock"))).toBe(steps.indexOf("calendarBooking.create") - 1);
  });

  it.each(["2020-01-05T10:00:00.000Z", "2027-01-05T03:11:00.000Z", "2027-01-05T10:10:00.000Z", "x"])("%s is no open slot: refused", async (startIso) => {
    seedToolData();
    expect((await book(startIso)).result.ok).toBe(false);
    expect(db.table("calendarBooking")).toEqual([]);
  });

  it("a slow calendar doesn't keep the person waiting", async () => {
    seedToolData();
    db.seed("calendarConnection", { id: "cal-1", organizationId: ORG, status: "ACTIVE", provider: "GOOGLE", calendarId: "primary", accessToken: "x", refreshToken: "x", expiresAt: new Date(Date.now() + 3_600_000), createdAt: new Date() });
    vi.mocked(fetch).mockImplementation(() => new Promise(() => undefined));
    expect((await book("2027-01-05T10:00:00.000Z")).result.ok).toBe(true);
  }, 10_000);

  it("no arguments: refused, not 500", async () => {
    const res = await tool("book_meeting", "null");
    expect(res).toMatchObject({ status: 200, result: { ok: false } });
  });

  it("puts the address in the notes, and emails nobody an invitation (CAL-088)", async () => {
    seedToolData();
    db.seed("calendarConnection", { id: "cal-1", organizationId: ORG, status: "ACTIVE", provider: "GOOGLE", calendarId: "primary", accessToken: "x", refreshToken: "x", expiresAt: new Date(Date.now() + 3_600_000), createdAt: new Date() });
    const res = await tool("book_meeting", { startIso: "2027-01-05T10:00:00.000Z", email: "jo@prospect.test" });
    await settle();
    expect(res.result.message).toContain("No confirmation is emailed");
    const events = vi.mocked(fetch).mock.calls.filter(([url]) => String(url).includes("/events"));
    for (const [, init] of events) {
      expect(JSON.parse(String(init?.body)).attendees).toBeUndefined();
      expect(String(init?.body)).toContain("Email: jo@prospect.test");
    }
    expect(events).toHaveLength(1);
  });
});

describe("a fact noted during the call", () => {
  const fact = (field: string, value: string) => tool("log_fact", { field, value });
  beforeEach(seedToolData);

  it("a spoken address never replaces the customer's: it becomes a note", async () => {
    await fact("email", "new@heard.test");
    expect(db.row("contact", "contact-1").email).toBe("p@prospect.test");
    expect(db.table("note")).toEqual([expect.objectContaining({ content: "[mid-call] email: new@heard.test", authorId: "user-1" })]);
    db.row("contact", "contact-1").email = null;
    await fact("email", "New@Heard.test");
    expect(db.row("contact", "contact-1").email).toBe("new@heard.test");
  });

  it("sent twice: one note", async () => {
    await fact("budget", "500");
    await fact("budget", "500");
    expect(db.table("note")).toHaveLength(1);
  });

  it("a database error: neither its text nor the words reach the assistant or the logs", async () => {
    db.failures.set("note.create", new Error("Invalid `note.create()` WORDS-db +14155550100"));
    const res = await fact("budget", "WORDS-said");
    expect(res.result).toEqual({ ok: false, message: "Unable to record that." });
    expect(logText()).not.toContain("WORDS");
    expect(JSON.stringify(db.table("callToolEvent"))).not.toContain("WORDS-db");
  });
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
    expect(db.written()).toEqual(["callLog.updateMany"]);
    expect(db.row("callLog", "cl-1")).toMatchObject({
      status: "VOICEMAIL", duration: 42, cost: 0.12, vapiCostCents: 13, geminiTokensIn: 11, geminiTokensOut: 7,
    });
    expect(db.row("callLog", "cl-1")).not.toHaveProperty("transcript");
    expect(JSON.stringify(db.writes)).not.toContain("WORDS");
    expect(vendor).toEqual([]);
    expect(queueAdd).not.toHaveBeenCalled();
    expect(logText()).not.toContain("WORDS");
  });

  it("marked while the report is being saved: the words are removed again and nothing starts (CAL-106)", async () => {
    // Read after the first check and before the report is saved.
    db.after.set("calendarBooking.findFirst", mark);
    expect((await endOfCall()).status).toBe(200);
    await settle();
    expect(db.after.size).toBe(0);
    expect(db.row("callLog", "cl-1")).toMatchObject({ transcript: "[REDACTED]", summary: "[REDACTED]", duration: 42 });
    expect(vendor).toEqual([]);
    expect(queueAdd).not.toHaveBeenCalled();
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

  it("ends with one follow-up job, and no push or embedding", async () => {
    asDemo();
    expect((await end()).status).toBe(200);
    await settle();
    expect(db.table("callLog")[0]).toMatchObject({ status: "NO_ANSWER", transcript: "AI: Hi" });
    expect(queueAdd).toHaveBeenCalledOnce();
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
    app.webhook({ type: "transcript", role: "user", transcript: text, call: { id: "call-new", monitor: { controlUrl: CONTROL }, customer: { number: "+14155550188" } } });

  it("reaches the list from the signed event and ends the call", async () => {
    await say("please stop calling me");
    await settle();
    expect(await findOptOut(db.prisma, "+14155550188", ORG)).not.toBeNull();
    expect(vendor).toEqual([END_CALL]);
    expect(logText()).not.toContain("+14155550188");
  });

  it("control: other words do nothing", async () => {
    await say("sounds good");
    await settle();
    expect(db.writes).toEqual([]);
    expect(vendor).toEqual([]);
  });
});

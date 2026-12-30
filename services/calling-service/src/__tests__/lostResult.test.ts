/**
 * CAL-210 — one result, whoever brings it: the webhook, the timer (also twice at
 * once), in any order and at the same moment; and what the timer asks Vapi.
 *
 * The real webhook, timer, result saving, opt-out checks, prompt counting and
 * vapiClient (with its breakers) on a fake database. Vapi is faked at axios,
 * other services at fetch. `gate` holds two writers at one database step so that
 * they really overlap.
 */
import { inspect } from "node:util";
import http from "node:http";
import crypto from "node:crypto";
import type { AddressInfo } from "node:net";
import { describe, it, expect, vi, beforeAll, beforeEach, afterAll, afterEach } from "vitest";
import express from "express";

const h = vi.hoisted(() => {
  process.env.VAPI_WEBHOOK_SECRET = "lost-result-webhook-secret";
  process.env.DNC_HASH_PEPPER = "test-pepper";
  const onAbort: (() => void)[] = [];
  return {
    get: vi.fn(),
    post: vi.fn(),
    queue: vi.fn(async (..._a: unknown[]) => ({})),
    index: vi.fn(async (..._a: unknown[]) => undefined),
    logs: [] as unknown[],
    reported: [] as unknown[][],
    tracked: [] as { close(): Promise<unknown> }[],
    breakers: [] as object[],
    onAbort,
    stopping: {
      aborted: false,
      addEventListener: (_event: string, fn: () => void) => void onAbort.push(fn),
    },
    /** "model.op" -> waits before it runs. */
    gates: new Map<string, () => Promise<void>>(),
  };
});

/** One client for both mocks: the fake database, with the gates in front. */
const gated = vi.hoisted(() => {
  let client: any;
  return async (gates: Map<string, () => Promise<void>>) => {
    if (client) return client;
    const db: any = (await vi.importActual<any>("../../../../tests/_helpers/fake-org-db")).fakeOrgDb();
    client = new Proxy(db, {
      get(target, model: string) {
        if (model in target) return target[model];
        if (model === "then") return undefined;
        return new Proxy(
          {},
          {
            get: (_t, op: string) => async (args?: unknown) => {
              await gates.get(`${model}.${op}`)?.();
              return target[model][op](args);
            },
          },
        );
      },
    });
    return client;
  };
});
vi.mock("../../../../shared/src/prisma/index", async () => {
  const client = await gated(h.gates);
  return { default: client, prisma: client };
});
vi.mock("@callora/shared", async () => {
  const actual = (path: string) => vi.importActual<any>(`../../../../shared/src/${path}`);
  const prisma = await gated(h.gates);
  const log = (...args: unknown[]) => void h.logs.push(args);
  const logger: any = { info: log, warn: log, error: log, debug: log, child: () => logger };
  return {
    ...(await (await import("./helpers/realPhone")).realPhone()),
    ...(await actual("quota/index")),
    ...(await actual("claims/index")),
    ...(await actual("errors")),
    internalHeaders: (await actual("internal")).internalHeaders,
    prisma,
    logger,
    reportError: (...args: unknown[]) => void h.reported.push(args),
    stopping: h.stopping,
    giveUp: new AbortController().signal,
    trackWorker: (w: { close(): Promise<unknown> }) => void h.tracked.push(w),
    watchWorker: () => undefined,
    setCircuitBreakerState: () => undefined,
    timeVendorCall: (_v: string, _o: string, fn: () => unknown) => fn(),
    withSpan: (...a: unknown[]) => (a[a.length - 1] as () => unknown)(),
  };
});
vi.mock("../lib/circuitBreaker.js", async () => {
  const real = await vi.importActual<typeof import("../lib/circuitBreaker")>("../lib/circuitBreaker");
  return {
    ...real,
    CircuitBreaker: class extends real.CircuitBreaker {
      constructor(options: ConstructorParameters<typeof real.CircuitBreaker>[0]) {
        super(options);
        h.breakers.push(this);
      }
    },
  };
});
vi.mock("axios", () => ({ default: { get: h.get, post: h.post, delete: vi.fn() } }));
vi.mock("../config.js", () => ({ getServiceSecret: async () => "test-key" }));
vi.mock("../lib/queue.js", () => ({ callQueue: { add: h.queue }, redisConnection: {} }));
vi.mock("../services/transcriptRag.js", () => ({ indexCallTranscript: h.index }));

import { prisma } from "@callora/shared";
import webhookRouter from "../routes/webhook.js";
import { askAfter, readLostCalls, startLostReports } from "../workers/lostReports.js";
import { createCall, getCall } from "../services/vapiClient.js";

type Row = Record<string, any>;
interface FakeDb {
  reset(): void;
  seed(model: string, ...rows: Row[]): void;
  rows(model: string): Row[];
  row(model: string, id: string): Row | undefined;
  failOnce(model: string, op: string, error?: Error): void;
  after(model: string, op: string, fn: () => void): void;
  callLog: { update(args: Row): Promise<unknown> };
  organization: { update(args: Row): Promise<unknown> };
}
const db = prisma as unknown as FakeDb;

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const PHONE = { a: "+14155552671", b: "+14155552672" } as const;
const DIGITS = "415555267";
const WORDS = "WORDS-spoken";
/** The AI talks far more than the person: a talk-ratio alert. */
const AI = `AI: ${"We have a great offer for your business today. ".repeat(6)}`;
const TALKED = `${AI}\nUser: I'm interested ${WORDS}`;
const STOP = `${AI}\nUser: Stop calling me ${WORDS}`;

let url = "";
let server: http.Server;
beforeAll(async () => {
  const app = express();
  app.use("/api/vapi", webhookRouter);
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/vapi/webhook`;
});
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

function webhook(message: unknown) {
  const body = JSON.stringify({ message });
  const signature = crypto.createHmac("sha256", process.env.VAPI_WEBHOOK_SECRET as string).update(body).digest("hex");
  return new Promise<number>((resolve, reject) => {
    const req = http.request(
      url,
      { method: "POST", agent: false, headers: { "content-type": "application/json", "x-vapi-signature": signature } },
      (res) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode ?? 0));
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}
const report = (id = "call-a", more: Row = {}) =>
  webhook({ type: "end-of-call-report", call: { id }, durationSeconds: 30, cost: 0.1, transcript: TALKED, summary: "sum", ...more });

/** What `GET /call/:id` returns, by call id. */
let vapi: Record<string, Row> = {};
const ended = (more: Row = {}): Row => ({ status: "ended", durationSeconds: 30, cost: 0.1, transcript: TALKED, analysis: { summary: "sum" }, ...more });
const asked = () => h.get.mock.calls.map((c) => String(c[0]).split("/call/")[1]);
const refusal = (status?: number) => Object.assign(new Error("Request failed"), { isAxiosError: true, ...(status && { response: { status } }) });

let sent: { url: string; body: Row }[] = [];
const notes = () => sent.filter((s) => s.url.endsWith("/internal/ghl/push/call-log")).map((s) => s.body);
const outreach = () => sent.filter((s) => s.url.endsWith("/internal/outreach/call-result")).map((s) => s.body);
const jobs = () => h.queue.mock.calls.map((c) => (c[2] as Row).jobId);
const call = (org = "a") => db.row("callLog", `cl-${org}`)!;
const lead = (org = "a") => db.row("lead", `lead-${org}`)!;
const alerts = () => db.rows("callSignal");
const variant = () => db.row("promptVariant", "pv")!;
const dnc = () => db.rows("dncEntry").map((r) => r.phoneE164);

const settle = async () => {
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
};
const until = async (what: () => boolean) => {
  for (let i = 0; i < 400; i++) {
    if (what()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error("timed out");
};
/** Holds the first to reach `key`; everyone after passes. */
function holdFirst(key: string) {
  let release: () => void = () => undefined;
  let held = false;
  h.gates.set(key, () => {
    if (held) return Promise.resolve();
    held = true;
    return new Promise<void>((resolve) => (release = resolve));
  });
  return { arrived: () => until(() => held), release: () => release() };
}
/** Holds everyone at `key` until the test opens it. */
function gate(key: string) {
  const waiting: (() => void)[] = [];
  h.gates.set(key, () => new Promise<void>((resolve) => void waiting.push(resolve)));
  return {
    arrived: (n: number) => until(() => waiting.length === n),
    open: () => {
      h.gates.delete(key);
      waiting.splice(0).forEach((go) => go());
    },
  };
}

/** An open call of one organisation's campaign, with everything that can follow. */
function seedCall(org: "a" | "b", ageMs: number, more: Row = {}) {
  db.seed("organization", { id: org, status: "ACTIVE", gdprDeletedAt: null });
  db.seed("campaign", { id: `camp-${org}`, organizationId: org, name: "Spring" });
  db.seed("lead", { id: `lead-${org}`, organizationId: org, campaignId: `camp-${org}`, phone: PHONE[org], status: "CALLED", doNotCall: false });
  db.seed("callLog", {
    id: `cl-${org}`, vapiCallId: `call-${org}`, leadId: `lead-${org}`, status: "IN_PROGRESS", duration: 0,
    transcript: null, summary: null, cost: null, createdAt: new Date(Date.now() - ageMs), ...more,
  });
}
/** A call with a booking, a prompt trial and an outreach recipient. */
function seedAll(ageMs = 20 * MIN) {
  seedCall("a", ageMs, { summary: "__outreach_recipient__:r1" });
  db.seed("promptVariant", { id: "pv", connected: 0, qualified: 0, booked: 0 });
  db.seed("promptTrial", { id: "t", vapiCallId: "call-a", variantId: "pv", outcome: "PENDING" });
  db.seed("calendarBooking", { id: "bk", organizationId: "a", bookedByCallId: "call-a", status: "CONFIRMED" });
}

/** The round again, `ms` later. Only the clock is moved. */
async function later(ms: number) {
  if (!vi.isFakeTimers()) vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Date.now() + ms);
  await readLostCalls();
  await settle();
}

beforeEach(() => {
  db.reset();
  askAfter.clear();
  h.gates.clear();
  h.logs.length = 0;
  h.reported.length = 0;
  h.tracked.length = 0;
  h.onAbort.length = 0;
  h.stopping.aborted = false;
  sent = [];
  vapi = {};
  h.queue.mockReset().mockImplementation(async () => ({}));
  h.index.mockReset().mockImplementation(async () => undefined);
  h.post.mockReset();
  h.get.mockReset().mockImplementation(async (address: string) => ({ data: vapi[address.split("/call/")[1]] ?? ended() }));
  for (const breaker of h.breakers) Object.assign(breaker, { state: "CLOSED", failures: 0, nextAttempt: 0 });
  vi.stubGlobal("fetch", vi.fn(async (address: unknown, init: RequestInit) => {
    sent.push({ url: String(address), body: JSON.parse(String(init.body)) });
    return new Response("{}");
  }));
  for (const level of ["log", "warn", "error", "info", "debug"] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => void h.logs.push(args));
  }
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** One result, one alert, one prompt count, one booking counted, and no cost added. */
function countedOnce() {
  expect(db.rows("callLog")).toHaveLength(1);
  expect(call()).toMatchObject({ status: "COMPLETED", duration: 30, cost: 0.1, vapiCostCents: 11 });
  expect(alerts()).toHaveLength(1);
  expect(variant()).toMatchObject({ connected: 1, qualified: 1, booked: 1 });
  expect(db.row("promptTrial", "t")).toMatchObject({ outcome: "BOOKED" });
  expect(lead().status).toBe("CALLED");
}

describe("once, however often and however close together", () => {
  it("the timer in two processes at the same moment", async () => {
    seedAll();
    // Both have read the open call and the prompt trial before either writes.
    const claim = gate("calendarBooking.findFirst");
    const both = Promise.all([readLostCalls(), readLostCalls()]);
    await claim.arrived(2);
    claim.open();
    await both;
    await settle();
    expect(asked()).toEqual(["call-a", "call-a"]);
    countedOnce();
    expect(jobs()).toEqual(["callCompleted-call-a"]);
    expect(notes()).toEqual([{ organizationId: "a", callLogId: "cl-a" }]);
    // Only the first goes on to outreach.
    expect(outreach().map((o) => o.disposition)).toEqual(["BOOKED"]);
  });

  it("the timer claims first while the report waits: the report's words win, one job, no second alert", async () => {
    seedAll();
    vapi["call-a"] = ended({ transcript: `${AI}\nUser: I'm interested, from the read` });
    // The report waits at its booking lookup; the timer passes it.
    const hold = holdFirst("calendarBooking.findFirst");
    const reportThere = report();
    await hold.arrived();
    await readLostCalls();
    expect(call().transcript).toContain("from the read");
    hold.release();
    expect(await reportThere).toBe(200);
    await settle();
    countedOnce();
    expect(call().transcript).toBe(TALKED);
    // The same job id twice is one job.
    expect(new Set(jobs())).toEqual(new Set(["callCompleted-call-a"]));
    expect(notes()).toEqual([{ organizationId: "a", callLogId: "cl-a" }]);
  });

  it("the report claims first while the timer waits: the timer overwrites nothing", async () => {
    seedAll();
    vapi["call-a"] = ended({ durationSeconds: 99, cost: 9, transcript: "User: from the read", endedReason: "voicemail" });
    const hold = holdFirst("calendarBooking.findFirst");
    const timerThere = readLostCalls();
    await hold.arrived();
    expect(await report()).toBe(200);
    hold.release();
    await timerThere;
    await settle();
    countedOnce();
    expect(call()).toMatchObject({ transcript: TALKED, summary: "sum" });
    expect(jobs()).toEqual(["callCompleted-call-a"]);
    expect(notes()).toEqual([{ organizationId: "a", callLogId: "cl-a" }]);
  });

  it("the report twice at the same moment", async () => {
    seedAll(MIN);
    const claim = gate("calendarBooking.findFirst");
    const both = Promise.all([report(), report()]);
    await claim.arrived(2);
    claim.open();
    expect(await both).toEqual([200, 200]);
    await settle();
    countedOnce();
    expect(new Set(jobs())).toEqual(new Set(["callCompleted-call-a"]));
    expect(notes()).toHaveLength(1);
  });

  it("two reports that both find the prompt trial pending count it once", async () => {
    seedAll(MIN);
    const trial = gate("promptTrial.findUnique");
    const both = Promise.all([report(), report()]);
    await trial.arrived(2);
    trial.open();
    expect(await both).toEqual([200, 200]);
    expect(variant()).toMatchObject({ connected: 1, qualified: 1, booked: 1 });
  });

  it("the report again after the timer: one job, one alert, costs set and not added", async () => {
    seedAll();
    await readLostCalls();
    await settle();
    expect(await report()).toBe(200);
    expect(await report()).toBe(200);
    await settle();
    countedOnce();
    expect(new Set(jobs())).toEqual(new Set(["callCompleted-call-a"]));
    expect(notes()).toEqual([{ organizationId: "a", callLogId: "cl-a" }]);
  });

  it("a talk the timer finds without its words: the job waits for the report that has them", async () => {
    seedAll();
    vapi["call-a"] = ended({ transcript: undefined });
    await readLostCalls();
    await settle();
    expect(call().status).toBe("COMPLETED");
    expect([jobs(), notes()]).toEqual([[], []]);
    expect(await report()).toBe(200);
    expect(call().transcript).toBe(TALKED);
    expect(jobs()).toEqual(["callCompleted-call-a"]);
  });

  it("the prompt counts don't move when the count itself can't be written", async () => {
    seedAll(MIN);
    db.failOnce("promptVariant", "update");
    expect(await report()).toBe(200);
    // The trial and the count belong together: both or neither.
    expect(db.row("promptTrial", "t")).toMatchObject({ outcome: "PENDING" });
    await report();
    expect(variant()).toMatchObject({ connected: 1, qualified: 1, booked: 1 });
  });
});

describe("the same result by either way", () => {
  it.each([
    ["customer-ended-call", "COMPLETED", "INTERESTED"],
    ["assistant-ended-call", "COMPLETED", "INTERESTED"],
    ["customer-did-not-answer", "NO_ANSWER", "NO_ANSWER"],
    ["ring-timeout", "NO_ANSWER", "NO_ANSWER"],
    ["voicemail", "VOICEMAIL", "NO_ANSWER"],
    ["silence-timed-out", "COMPLETED", "INTERESTED"],
    ["exceeded-max-duration", "COMPLETED", "INTERESTED"],
    [undefined, "COMPLETED", "INTERESTED"],
  ])("%s", async (endedReason, status, disposition) => {
    const fields = {
      endedReason,
      durationSeconds: 30,
      cost: 0.123,
      costBreakdown: { llm: 0.05, llmPromptTokens: 11, llmCompletionTokens: 7 },
      transcript: TALKED,
    };
    const row = () => {
      const { createdAt: _createdAt, ...rest } = call();
      return rest;
    };
    seedCall("a", 20 * MIN, { summary: "__outreach_recipient__:r1" });
    expect(await report("call-a", { ...fields, summary: undefined, analysis: { summary: "sum" } })).toBe(200);
    await settle();
    const byReport = { row: row(), outreach: outreach() };

    db.reset();
    sent = [];
    seedCall("a", 20 * MIN, { summary: "__outreach_recipient__:r1" });
    vapi["call-a"] = ended(fields);
    await readLostCalls();
    await settle();

    expect(byReport.row).toMatchObject({ status, vapiCostCents: 14, geminiTokensIn: 11, geminiTokensOut: 7, summary: "sum" });
    expect(row()).toEqual(byReport.row);
    expect(outreach()).toEqual(byReport.outreach);
    expect(outreach()).toEqual([{ outreachRecipientId: "r1", callLogId: "cl-a", disposition, summary: "sum" }]);
  });

  it.each(["report", "timer"])("the AI used its do-not-call tool: outreach stops, though our words don't match (%s, CAL-285)", async (who) => {
    seedCall("a", 20 * MIN, { summary: "__outreach_recipient__:r1" });
    const fields = {
      endedReason: "assistant-ended-call", durationSeconds: 30, transcript: "AI: Hello\nUser: Laat me met rust",
      artifact: { messages: [{ role: "tool_calls", toolCalls: [{ type: "function", function: { name: "do_not_call", arguments: "{}" } }] }] },
    };
    if (who === "report") expect(await report("call-a", fields)).toBe(200);
    else {
      vapi["call-a"] = ended(fields);
      await readLostCalls();
    }
    await settle();
    expect(outreach().map((o) => o.disposition)).toEqual(["NOT_INTERESTED"]);
  });

  it("a read without costs or words leaves what the call log has", async () => {
    seedCall("a", 20 * MIN, { duration: 7, cost: 1.5, vapiCostCents: 150, summary: "kept", transcript: "kept words" });
    vapi["call-a"] = { status: "ended", endedReason: "customer-did-not-answer" };
    await readLostCalls();
    expect(call()).toMatchObject({ status: "NO_ANSWER", duration: 7, cost: 1.5, vapiCostCents: 150, summary: "kept", transcript: "kept words" });
  });
});

describe("a spoken opt-out in a lost report", () => {
  const optedOut = () => {
    expect(lead()).toMatchObject({ doNotCall: true, status: "DO_NOT_CALL" });
    expect(dnc()).toEqual([PHONE.a]);
  };

  it.each([
    ["20 minutes", 20 * MIN, 1],
    ["30 days", 30 * DAY, 0],
  ])("is saved %s later", async (_age, ageMs, followUps) => {
    seedCall("a", ageMs);
    vapi["call-a"] = ended({ transcript: STOP });
    await readLostCalls();
    optedOut();
    expect(call().status).toBe("COMPLETED");
    await settle();
    expect(jobs()).toHaveLength(followUps);
    expect(notes()).toHaveLength(followUps);
    expect(h.post).not.toHaveBeenCalled();
  });

  it("is saved for a closed organisation, and nothing said is stored", async () => {
    seedCall("a", 30 * DAY);
    db.reset();
    db.seed("organization", { id: "a", status: "ACTIVE", gdprDeletedAt: new Date() });
    db.seed("lead", { id: "lead-a", organizationId: "a", phone: PHONE.a, doNotCall: false, status: "CALLED" });
    db.seed("callLog", { id: "cl-a", vapiCallId: "call-a", leadId: "lead-a", status: "IN_PROGRESS", duration: 0, createdAt: new Date(Date.now() - DAY * 30) });
    vapi["call-a"] = ended({ transcript: STOP });
    await readLostCalls();
    await settle();
    optedOut();
    expect(call()).toMatchObject({ status: "COMPLETED", duration: 30, vapiCostCents: 11 });
    expect(JSON.stringify(db.rows("callLog"))).not.toContain(WORDS);
    expect([sent, jobs(), alerts()]).toEqual([[], [], []]);
  });

  it("in a voicemail or an unclear summary blocks the lead", async () => {
    seedCall("a", 20 * MIN);
    vapi["call-a"] = ended({ transcript: undefined, analysis: { summary: "The user asked to be removed from the list and not to be called again." } });
    await readLostCalls();
    expect(lead().doNotCall).toBe(true);
  });

  it("can't be saved: the call stays open, is reported, and is read again an hour later", async () => {
    seedCall("a", 20 * MIN);
    vapi["call-a"] = ended({ transcript: STOP });
    db.failOnce("dncEntry", "upsert");
    await readLostCalls();
    expect(call().status).toBe("IN_PROGRESS");
    expect(h.reported.map((r) => (r[2] as Error).name)).toContain("OptOutNotSavedError");
    await later(HOUR);
    expect(dnc()).toEqual([PHONE.a]);
    expect(call().status).toBe("COMPLETED");
  });
});

describe("a closed organisation", () => {
  const mark = () => void db.organization.update({ where: { id: "a" }, data: { gdprDeletedAt: new Date() } });
  const noWords = () => {
    expect(JSON.stringify(db.rows("callLog"))).not.toContain(WORDS);
    expect(JSON.stringify(db.rows("callSignal"))).not.toContain(WORDS);
    expect([sent, jobs(), alerts(), h.index.mock.calls]).toEqual([[], [], [], []]);
  };

  it.each(["timer", "report"])("closed before the result: costs only (%s)", async (who) => {
    seedCall("a", 20 * MIN);
    mark();
    if (who === "timer") await readLostCalls();
    else expect(await report()).toBe(200);
    await settle();
    expect(call()).toMatchObject({ status: "COMPLETED", duration: 30, vapiCostCents: 11 });
    noWords();
  });

  it.each(["timer", "report"])("closed between the save and the second check: redacted, nothing follows (%s)", async (who) => {
    seedAll();
    db.after("callLog", "updateMany", mark);
    if (who === "timer") await readLostCalls();
    else expect(await report()).toBe(200);
    await settle();
    expect(call()).toMatchObject({ transcript: "[REDACTED]", summary: "[REDACTED]" });
    noWords();
  });

  it("the second check fails on the report: nothing is saved, and the report sent again does everything once", async () => {
    seedAll(MIN);
    const before = db.row("callLog", call()!.id as string);
    db.after("callLog", "updateMany", () => db.failOnce("organization", "findUnique"));
    expect(await report()).toBe(500);
    expect(call()).toMatchObject({ status: "IN_PROGRESS", transcript: before!.transcript ?? null, summary: before!.summary });
    expect(jobs()).toEqual([]);
    expect(await report()).toBe(200);
    await settle();
    expect(call()).toMatchObject({ status: "COMPLETED" });
    expect(jobs()).toEqual(["callCompleted-call-a"]);
    expect(notes()).toHaveLength(1);
    expect(outreach()).toHaveLength(1);
  });

  it("a report whose second check fails takes nothing back from another one saved meanwhile", async () => {
    seedAll(MIN);
    expect(await report("call-a", { transcript: "User: from the first" })).toBe(200);
    db.after("callLog", "update", () => db.failOnce("organization", "findUnique"));
    expect(await report("call-a", { transcript: "User: from the second" })).toBe(500);
    await settle();
    expect(call()).toMatchObject({ status: "COMPLETED", transcript: "User: from the first" });
    expect(jobs()).toEqual(["callCompleted-call-a"]);
  });

  it("the timer's second check fails just as the organisation closes: no words stay", async () => {
    seedCall("a", 20 * MIN);
    db.after("callLog", "updateMany", () => {
      mark();
      db.failOnce("organization", "findUnique");
    });
    await readLostCalls();
    await later(HOUR);
    expect(JSON.stringify(db.rows("callLog"))).not.toContain(WORDS);
  });
});

describe("24 hours after the call's start", () => {
  it("a report just under: note, index and job", async () => {
    seedAll(DAY - MIN);
    expect(await report()).toBe(200);
    await settle();
    expect(jobs()).toEqual(["callCompleted-call-a"]);
    expect(notes()).toHaveLength(1);
    expect(h.index).toHaveBeenCalledOnce();
  });

  it("a report just over: saved, counted, opt-out and outreach, but no job, note or index", async () => {
    seedAll(DAY + MIN);
    expect(await report("call-a", { transcript: STOP })).toBe(200);
    expect(await report("call-a", { transcript: STOP })).toBe(200);
    await settle();
    expect(call()).toMatchObject({ status: "COMPLETED", transcript: STOP, vapiCostCents: 11 });
    expect(lead().doNotCall).toBe(true);
    expect(outreach().length).toBeGreaterThan(0);
    expect(db.row("promptTrial", "t")).toMatchObject({ outcome: "REJECTED" });
    expect([jobs(), notes(), h.index.mock.calls]).toEqual([[], [], []]);
  });

  it("a report just over whose second check fails: no job either", async () => {
    seedCall("a", DAY + MIN);
    db.after("callLog", "updateMany", () => db.failOnce("organization", "findUnique"));
    expect(await report()).toBe(500);
    expect(jobs()).toEqual([]);
  });

  it.each([
    ["20 minutes", 20 * MIN, true],
    ["just under 24 hours", DAY - MIN, true],
    ["just over 24 hours", DAY + MIN, false],
  ])("what the timer finds after %s: saved, nobody is dialled, followed up: %s", async (_what, ageMs, followed) => {
    seedAll(ageMs);
    await readLostCalls();
    await settle();
    expect(call()).toMatchObject({ status: "COMPLETED", transcript: TALKED });
    expect(outreach().map((o) => o.disposition)).toEqual(["BOOKED"]);
    expect(jobs()).toEqual(followed ? ["callCompleted-call-a"] : []);
    expect(notes()).toEqual(followed ? [{ organizationId: "a", callLogId: "cl-a" }] : []);
    expect(h.index.mock.calls).toHaveLength(followed ? 1 : 0);
    expect(h.post).not.toHaveBeenCalled();
    expect(lead().status).toBe("CALLED");
  });
});

describe("what the timer asks", () => {
  it.each([
    [14 * MIN, []],
    [15 * MIN, ["call-a"]],
  ])("a call %i ms old", async (ageMs, expected) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    seedCall("a", ageMs);
    await readLostCalls();
    expect(asked()).toEqual(expected);
  });

  it("never a sandbox call, a call without a Vapi id, or a finished one", async () => {
    seedCall("a", DAY, { vapiCallId: "sandbox_1" });
    db.seed("callLog", { id: "n", vapiCallId: null, leadId: "lead-a", status: "IN_PROGRESS", createdAt: new Date(Date.now() - DAY) });
    for (const status of ["COMPLETED", "NO_ANSWER", "VOICEMAIL", "FAILED", "UNKNOWN", "BLOCKED_DNC"]) {
      db.seed("callLog", { id: status, vapiCallId: status, leadId: "lead-a", status, createdAt: new Date(Date.now() - DAY) });
    }
    await readLostCalls();
    expect(h.get).not.toHaveBeenCalled();
  });

  it("the newest 100 first, one after the other, and the rest in the next round", async () => {
    seedCall("a", 16 * MIN);
    for (let i = 0; i < 100; i++) {
      db.seed("callLog", { id: `x${i}`, vapiCallId: `x${i}`, leadId: "lead-a", status: "IN_PROGRESS", createdAt: new Date(Date.now() - 20 * MIN - i * 1000) });
    }
    let open = 0;
    let most = 0;
    h.get.mockImplementation(async () => {
      most = Math.max(most, ++open);
      await new Promise((r) => setImmediate(r));
      open--;
      return { data: { status: "in-progress" } };
    });
    await readLostCalls();
    expect(asked()).toHaveLength(100);
    expect(asked()[0]).toBe("call-a");
    expect(asked()).not.toContain("x99");
    expect(most).toBe(1);
    await readLostCalls();
    expect(asked().slice(100)).toEqual(["x99"]);
  });

  it("not again within the hour, and only once a day after a day", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    seedCall("a", 20 * MIN);
    vapi["call-a"] = { status: "in-progress" };
    await readLostCalls();
    await later(59 * MIN);
    expect(asked()).toHaveLength(1);
    await later(MIN);
    expect(asked()).toHaveLength(2);
    // Now a day old.
    await later(DAY);
    expect(asked()).toHaveLength(3);
    await later(HOUR);
    await later(DAY - HOUR - MIN);
    expect(asked()).toHaveLength(3);
    await later(MIN);
    expect(asked()).toHaveLength(4);
    // Still running after a day: it stays open.
    expect(call().status).toBe("IN_PROGRESS");
    expect(askAfter.size).toBe(1);
  });

  it.each([404, 410])("Vapi says %i: a young call stays open, a day-old one is given up and reported", async (status) => {
    seedCall("a", 23 * HOUR);
    h.get.mockRejectedValue(refusal(status));
    await readLostCalls();
    expect(call().status).toBe("IN_PROGRESS");
    expect(h.reported).toEqual([]);
    await later(HOUR);
    expect(call()).toMatchObject({ status: "UNKNOWN", duration: 0, cost: null });
    expect(h.reported.map((r) => (r[2] as Error).name)).toEqual(["LostCallsGivenUpError"]);
    expect([jobs(), sent]).toEqual([[], []]);
    expect(lead()).toMatchObject({ status: "CALLED", doNotCall: false });
    expect(inspect(h.logs)).toContain("givenUp: 1");
  });

  it.each([400, 422])("Vapi says %i: that doesn't mean it has no such call, so it stays open and is asked for daily", async (status) => {
    seedCall("a", 2 * DAY);
    h.get.mockRejectedValue(refusal(status));
    await readLostCalls();
    await later(DAY);
    expect(asked()).toHaveLength(2);
    expect(call().status).toBe("IN_PROGRESS");
    h.get.mockResolvedValue({ data: ended({ transcript: STOP }) });
    await later(DAY);
    expect(lead().doNotCall).toBe(true);
  });

  it("a report that comes while Vapi says 404 is not overwritten with UNKNOWN", async () => {
    seedCall("a", 2 * DAY);
    h.get.mockImplementation(async () => {
      await report();
      throw refusal(404);
    });
    await readLostCalls();
    expect(call().status).toBe("COMPLETED");
    expect(h.reported).toEqual([]);
  });

  const outages: [string, () => unknown][] = [
    ["401", () => refusal(401)],
    ["403", () => refusal(403)],
    ["429", () => refusal(429)],
    ["500", () => refusal(500)],
    ["503", () => refusal(503)],
    ["a time-out", () => Object.assign(new Error("timeout of 15000ms exceeded"), { code: "ECONNABORTED" })],
  ];

  it.each(outages)("%s ends the round and gives nothing up, for days", async (_what, error) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    seedCall("a", 3 * DAY);
    seedCall("b", 3 * DAY + MIN);
    h.get.mockRejectedValue(error());
    await readLostCalls();
    expect(asked()).toEqual(["call-a"]);
    expect(h.reported).toHaveLength(1);
    // The other one is next.
    await later(5 * MIN);
    expect(asked()).toEqual(["call-a", "call-b"]);
    for (let i = 0; i < 3; i++) await later(DAY);
    expect([call("a").status, call("b").status]).toEqual(["IN_PROGRESS", "IN_PROGRESS"]);
    h.get.mockImplementation(async () => ({ data: ended() }));
    await later(DAY);
    await later(5 * MIN);
    expect([call("a").status, call("b").status]).toEqual(["COMPLETED", "COMPLETED"]);
  });

  it("the breaker open: the call wasn't asked for, so it isn't put off", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    for (const breaker of h.breakers) Object.assign(breaker, { state: "OPEN", nextAttempt: Date.now() + 30_000 });
    seedCall("a", 3 * DAY);
    await readLostCalls();
    expect(h.get).not.toHaveBeenCalled();
    expect(askAfter.size).toBe(0);
    expect(call().status).toBe("IN_PROGRESS");
    await later(5 * MIN);
    expect(call().status).toBe("COMPLETED");
  });

  it("a call that always fails doesn't hold up the others", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    seedCall("a", 20 * MIN);
    seedCall("b", 30 * MIN);
    h.get.mockImplementation(async (address: string) => {
      if (address.endsWith("call-a")) throw refusal(500);
      return { data: ended() };
    });
    await readLostCalls();
    await later(5 * MIN);
    expect(call("b").status).toBe("COMPLETED");
  });

  it("a call whose save always fails doesn't hold up the same round", async () => {
    seedCall("a", 20 * MIN);
    seedCall("b", 30 * MIN);
    db.failOnce("callLog", "updateMany");
    await readLostCalls();
    expect([call("a").status, call("b").status]).toEqual(["IN_PROGRESS", "COMPLETED"]);
    expect(h.reported).toHaveLength(1);
  });

  it("giving up that can't be written is reported, and the round goes on", async () => {
    seedCall("a", 2 * DAY);
    seedCall("b", 2 * DAY + MIN);
    h.get.mockImplementation(async (address: string) => {
      if (address.endsWith("call-a")) throw refusal(404);
      return { data: ended() };
    });
    // The first write is call b's result.
    db.after("callLog", "updateMany", () => db.failOnce("callLog", "updateMany"));
    await readLostCalls();
    expect([call("a").status, call("b").status]).toEqual(["IN_PROGRESS", "COMPLETED"]);
    expect(h.reported).toHaveLength(1);
  });

  it("a report after UNKNOWN counts as the first: note and job", async () => {
    seedAll(20 * HOUR);
    call();
    await db.callLog.update({ where: { id: "cl-a" }, data: { status: "UNKNOWN" } });
    expect(await report()).toBe(200);
    await settle();
    countedOnce();
    expect(jobs()).toEqual(["callCompleted-call-a"]);
    expect(notes()).toHaveLength(1);
  });

  const manyGone = (n: number) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    seedCall("a", 3 * DAY);
    for (let i = 1; i < n; i++) {
      db.seed("callLog", { id: `x${i}`, vapiCallId: `x${i}`, leadId: "lead-a", status: "IN_PROGRESS", createdAt: new Date(Date.now() - 3 * DAY) });
    }
    return () => db.rows("callLog").filter((c) => c.status === "UNKNOWN").length;
  };

  it("calls Vapi no longer has don't open the breaker: they are given up in one round", async () => {
    const givenUp = manyGone(21);
    seedCall("b", 20 * MIN);
    h.get.mockImplementation(async (address: string) => {
      if (address.endsWith("call-b")) return { data: ended() };
      throw refusal(404);
    });
    await readLostCalls();
    expect(givenUp()).toBe(21);
  });

  it.each([[9, 9], [10, 0]])("Vapi knows none of %i calls: %i given up", async (n, expected) => {
    const givenUp = manyGone(n);
    h.get.mockRejectedValue(refusal(404));
    await readLostCalls();
    expect(givenUp()).toBe(expected);
    expect(h.reported.map((r) => (r[2] as Error).name)).toEqual([expected ? "LostCallsGivenUpError" : "NoCallKnownError"]);
  });

  it("young calls count too: Vapi knows none of 25, so the 5 old ones stay open", async () => {
    const givenUp = manyGone(5);
    for (let i = 0; i < 20; i++) {
      db.seed("callLog", { id: `y${i}`, vapiCallId: `y${i}`, leadId: "lead-a", status: "IN_PROGRESS", createdAt: new Date(Date.now() - HOUR) });
    }
    h.get.mockRejectedValue(refusal(404));
    await readLostCalls();
    expect(givenUp()).toBe(0);
    expect(h.reported.map((r) => (r[2] as Error).name)).toEqual(["NoCallKnownError"]);
  });

  it("a round that an outage ends gives nothing up, unless Vapi knew a call", async () => {
    const givenUp = manyGone(30);
    let n = 0;
    h.get.mockImplementation(async () => {
      throw refusal(++n <= 9 ? 404 : 500);
    });
    await readLostCalls();
    expect(givenUp()).toBe(0);
  });

  it("ten failed reads stop neither a call going out nor the reads that act on an opt-out", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    for (let i = 0; i < 10; i++) {
      db.seed("callLog", { id: `x${i}`, vapiCallId: `x${i}`, leadId: "lead-a", status: "IN_PROGRESS", createdAt: new Date(Date.now() - HOUR) });
    }
    h.get.mockRejectedValue(refusal(500));
    await readLostCalls();
    for (let i = 0; i < 9; i++) await later(1000);
    // Five reads, then their own breaker is open.
    expect(h.get.mock.calls.length).toBe(5);
    h.post.mockResolvedValue({ data: { id: "new-call" } });
    await expect(
      createCall({ phoneNumberId: "p", maxDurationSeconds: 60, toNumber: PHONE.a, customerName: "x", firstMessage: "hi", systemPrompt: "s" }),
    ).resolves.toEqual({ id: "new-call" });
    // The live turn's and the opt-out's read of a call.
    h.get.mockResolvedValue({ data: { status: "ended" } });
    await expect(getCall("other")).resolves.toEqual({ status: "ended" });
  });

  it("stops at the stop signal", async () => {
    seedCall("a", 20 * MIN);
    seedCall("b", 30 * MIN);
    h.get.mockImplementation(async () => {
      h.stopping.aborted = true;
      return { data: ended() };
    });
    await readLostCalls();
    expect(asked()).toEqual(["call-a"]);
    // The one in hand is saved, the other untouched.
    expect([call("a").status, call("b").status]).toEqual(["COMPLETED", "IN_PROGRESS"]);
    expect(askAfter.has("cl-b")).toBe(false);
  });
});

describe("the 5 minutes after a call's end", () => {
  it.each([
    [4 * MIN, "IN_PROGRESS"],
    [5 * MIN, "COMPLETED"],
  ])("ended %i ms ago: %s", async (ago, status) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    seedCall("a", HOUR);
    vapi["call-a"] = ended({ endedAt: new Date(Date.now() - ago).toISOString() });
    await readLostCalls();
    expect(call().status).toBe(status);
    // Left open: read again next round, not in an hour.
    expect(askAfter.has("cl-a")).toBe(status === "COMPLETED");
  });

  it("a timely report then does everything, note included", async () => {
    seedAll();
    vapi["call-a"] = ended({ endedAt: new Date(Date.now() - MIN).toISOString() });
    await readLostCalls();
    expect(await report()).toBe(200);
    await settle();
    countedOnce();
    expect(notes()).toHaveLength(1);
    expect(jobs()).toEqual(["callCompleted-call-a"]);
  });
});

describe("two organisations in one round", () => {
  it("each gets its own result, opt-out, outreach stop, alert and job", async () => {
    seedCall("a", 20 * MIN, { summary: "__outreach_recipient__:ra" });
    seedCall("b", 30 * MIN, { summary: "__outreach_recipient__:rb" });
    // Organisation b's booking under a's call id is not a's.
    db.seed("calendarBooking", { id: "bk", organizationId: "b", bookedByCallId: "call-a", status: "CONFIRMED" });
    vapi["call-a"] = ended({ durationSeconds: 11, transcript: `${AI}\nUser: who is this?` });
    vapi["call-b"] = ended({ durationSeconds: 22, transcript: STOP });
    await readLostCalls();
    await settle();

    expect([call("a").duration, call("b").duration]).toEqual([11, 22]);
    expect([lead("a").doNotCall, lead("b").doNotCall]).toEqual([false, true]);
    expect(dnc()).toEqual([PHONE.b]);
    expect(outreach().map((o) => [o.outreachRecipientId, o.callLogId, o.disposition])).toEqual([
      ["ra", "cl-a", "OTHER"],
      ["rb", "cl-b", "NOT_INTERESTED"],
    ]);
    expect(alerts().filter((s) => s.kind === "TALK_RATIO_ALERT").map((s) => [s.organizationId, s.callLogId])).toEqual([["a", "cl-a"], ["b", "cl-b"]]);

    expect(h.queue.mock.calls.map((c) => c[1])).toEqual([
      { vapiCallId: "call-a", callLogId: "cl-a", leadId: "lead-a" },
      { vapiCallId: "call-b", callLogId: "cl-b", leadId: "lead-b" },
    ]);
  });
});

describe("logs hold no number or words", () => {
  const quoting = () => Object.assign(new Error(`Invalid invocation ${PHONE.a} ${WORDS}`), { code: "P2000" });

  it.each([
    ["callLog", "findUnique"],
    ["callLog", "updateMany"],
    ["lead", "updateMany"],
    ["dncEntry", "upsert"],
    ["organization", "findUnique"],
  ])("a failing %s.%s", async (model, op) => {
    seedAll();
    vapi["call-a"] = ended({ transcript: STOP });
    db.failOnce(model, op, quoting());
    await readLostCalls();
    await settle();
    expect(h.logs.length).toBeGreaterThan(0);
    const text = inspect(h.logs, { depth: 8, breakLength: Infinity });
    expect(text).not.toContain(DIGITS);
    expect(text).not.toContain(WORDS);
  });
});

describe("startLostReports", () => {
  beforeEach(() => vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] }));
  const flush = async () => {
    for (let i = 0; i < 200; i++) await new Promise((r) => setImmediate(r));
  };

  it("reads every 5 minutes, never two rounds at once, and a shutdown waits for the round", async () => {
    seedCall("a", HOUR);
    let answer: () => void = () => undefined;
    h.get.mockImplementation(() => new Promise((resolve) => (answer = () => resolve({ data: ended() }))));
    startLostReports();
    await vi.advanceTimersByTimeAsync(5 * MIN - 1);
    await flush();
    expect(h.get).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await flush();
    expect(h.get).toHaveBeenCalledOnce();

    seedCall("b", HOUR);
    await vi.advanceTimersByTimeAsync(5 * MIN);
    await flush();
    expect(h.get).toHaveBeenCalledOnce();

    let closed = false;
    void h.tracked[0].close().then(() => (closed = true));
    await flush();
    expect(closed).toBe(false);
    h.stopping.aborted = true;
    h.onAbort.forEach((fn) => fn());
    answer();
    await flush();
    expect(closed).toBe(true);
    expect(call().status).toBe("COMPLETED");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("a round that fails is reported, and the next one runs", async () => {
    seedCall("a", HOUR);
    db.failOnce("callLog", "findMany");
    startLostReports();
    await vi.advanceTimersByTimeAsync(5 * MIN);
    await flush();
    expect(h.reported).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(5 * MIN);
    await flush();
    expect(call().status).toBe("COMPLETED");
  });
});

describe("a trial call dearer than planned (CAL-076)", () => {
  const codes = () => h.reported.map((r) => (r[2] as { code?: string }).code);
  it.each([
    ["Spring", "TRIAL", 0.28, 1],
    ["__DEMO__", "TRIAL", 0.28, 1],
    ["Spring", "TRIAL", 0.27, 0],
    ["Spring", "ACTIVE", 0.28, 0],
  ])("%s, %s, $%d: reported %i times", async (name, status, cost, times) => {
    seedCall("a", MIN);
    await (db as any).organization.update({ where: { id: "a" }, data: { status } });
    await (db as any).campaign.update({ where: { id: "camp-a" }, data: { name } });
    expect(await report("call-a", { cost, durationSeconds: 120 })).toBe(200);
    await settle();
    expect(codes().filter((c) => c === "TRIAL_CALL_COST")).toHaveLength(times);
  });
});

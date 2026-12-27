/**
 * CAL-174 — transcript index, transcript search and shadow runs ask Gemini only
 * after the token limit and the spend cap have passed, and record the tokens.
 * Real shared check and `recordUsage` on a fake database; billing-service is a
 * stubbed `fetch`.
 */
import { describe, it, expect, vi, beforeAll, beforeEach, afterAll, afterEach } from "vitest";
import express from "express";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { inspect } from "node:util";
import { prisma } from "@callora/shared";
import { indexCallTranscript, findSimilarChunks } from "../services/transcriptRag.js";
import { handleFindSimilarCalls } from "../services/callTools.js";
import callConfigRouter from "../routes/callConfig.js";

const h = vi.hoisted(() => {
  const lines: unknown[] = [];
  const log = (...a: unknown[]) => void lines.push(a);
  return {
    generate: vi.fn(),
    embed: vi.fn(),
    billing: vi.fn(),
    lines,
    logger: { info: log, warn: log, error: log, debug: log },
  };
});

vi.mock("../../../../shared/src/prisma/index", async () => ({
  default: (await vi.importActual<any>("../../../../tests/_helpers/fake-org-db")).fakeOrgDb(),
}));
vi.mock("../../../../shared/src/observability/logger", () => ({ logger: h.logger }));
vi.mock("@callora/shared", async () => {
  const quota = await vi.importActual<any>("../../../../shared/src/quota/index");
  const limits = await vi.importActual<any>("../../../../shared/src/quota/gemini");
  return {
    ...(await vi.importActual<object>("@callora/shared")),
    ...quota,
    ...limits,
    prisma: (await vi.importActual<any>("../../../../tests/_helpers/fake-org-db")).fakeOrgDb(),
    logger: h.logger,
  };
});
vi.mock("@google/generative-ai", () => ({
  GoogleGenerativeAI: class {
    getGenerativeModel() {
      return { generateContent: h.generate, embedContent: h.embed };
    }
  },
}));
// Off for launch (transcriptSearch.test.ts); the code behind it stays tested.
vi.mock("../lib/transcriptSearch.js", () => ({ TRANSCRIPT_SEARCH_ENABLED: true }));
vi.mock("../config.js", () => ({ getServiceSecret: async () => "test-key" }));
vi.mock("../lib/queue.js", () => ({ callQueue: { add: vi.fn() }, redisConnection: {} }));
vi.mock("../middleware/requireAuth.js", async (original) => ({
  ...(await original<object>()),
  authenticate: (req: any, _res: unknown, next: () => void) => {
    req.user = { organizationId: "org-a" };
    next();
  },
}));

// The shape of tests/_helpers/fake-org-db.ts; importing its type would leave tsc's rootDir.
type Row = Record<string, any>;
interface FakeDb {
  reset(): void;
  seed(model: string, ...rows: Row[]): void;
  rows(model: string): Row[];
  row(model: string, id: string): Row | undefined;
  failOnce(model: string, op: string, error?: Error): void;
  after(model: string, op: string, fn: () => void): void;
  onRaw(fn: (sql: string, values: unknown[]) => unknown): void;
  $executeRaw?: (sql: TemplateStringsArray, ...values: unknown[]) => Promise<number>;
}
const db = prisma as unknown as FakeDb;

const ORG = "org-a";
const WORDS = "PRIVATE-WORDS";
/** Longer than 25 pieces. */
const LONG = `${WORDS} `.repeat(2500);
const QUERY = "PRIVATE-QUERY pricing";
const raw: { sql: string; values: unknown[] }[] = [];

const realFetch = globalThis.fetch;
let server: Server;
let url = "";

beforeAll(async () => {
  vi.stubGlobal("fetch", (input: string, init?: RequestInit) =>
    String(input).endsWith("/internal/spend-cap/check") ? h.billing(input, init) : realFetch(input, init),
  );
  const app = express();
  const { guardApp } = await vi.importActual<any>("../../../../shared/src/observability/crashGuard");
  const finish = guardApp(app, "calling-service", () => undefined);
  app.use(express.json());
  app.use("/api/call-config", callConfigRouter);
  finish();
  server = app.listen(0, "127.0.0.1");
  await new Promise<void>((r) => server.once("listening", () => r()));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/call-config`;
});
afterAll(() => {
  server.closeAllConnections();
  server.close();
  vi.unstubAllGlobals();
});

const now = new Date();
const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);
const monthEnd = new Date(now.getFullYear(), now.getMonth() + 1, 1);

function seedOrg(org: string, { limit = null as number | null, used = 0, subscribed = true } = {}) {
  db.seed("plan", { id: `plan-${org}`, maxGeminiTokensPerMonth: limit });
  db.seed("organization", { id: org, gdprDeletedAt: null, status: "ACTIVE" });
  if (subscribed) db.seed("subscription", { id: `sub-${org}`, organizationId: org, planId: `plan-${org}` });
  db.seed("usageRecord", {
    id: `usage-${org}`,
    organizationId: org,
    periodStart: monthStart,
    periodEnd: monthEnd,
    aiTokens: used,
  });
}

function seedCall(id: string, transcript = "Customer: PRIVATE-WORDS", org = ORG) {
  db.seed("lead", { id: `lead-${id}`, organizationId: org, industry: null, status: "CALLED" });
  db.seed("callLog", { id, vapiCallId: `vapi-${id}`, leadId: `lead-${id}`, transcript, createdAt: new Date() });
}

const tokens = (org = ORG): number => db.row("usageRecord", `usage-${org}`)!.aiTokens;
const embeddings = () => db.rows("callEmbedding");
const cents = () => h.billing.mock.calls.map(([, init]) => JSON.parse(init.body).costCents);
const logged = () => inspect(h.lines, { depth: 8 });

const evaluation = (text = '{"estOutcome":"BOOKED","reason":"r"}') => ({
  response: { text: () => text, usageMetadata: { totalTokenCount: 100 } },
});

beforeEach(() => {
  db.reset();
  raw.length = 0;
  h.lines.length = 0;
  seedOrg(ORG);
  h.billing.mockReset().mockImplementation(async () => new Response("{}", { status: 200 }));
  h.embed.mockReset().mockImplementation(async () => ({ embedding: { values: [0.1, 0.2] } }));
  h.generate.mockReset().mockImplementation(async () => evaluation());
  db.$executeRaw = async (_sql, ...v) => {
    db.seed("callEmbedding", { id: v[0], organizationId: v[1], callLogId: v[2], content: v[5] });
    return 1;
  };
  db.onRaw((sql, values) => {
    raw.push({ sql, values });
    return db
      .rows("callEmbedding")
      .filter((r) => r.organizationId === values[1])
      .map((r) => ({ callLogId: r.callLogId, content: r.content, outcome: "WON", distance: 0.1 }));
  });
  for (const m of ["log", "warn", "error", "info"] as const) {
    vi.spyOn(console, m).mockImplementation((...a) => void h.lines.push(a));
  }
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

/** Every way the check can say no. None may let a request reach Gemini. */
const REFUSALS: [string, () => void, number, string][] = [
  ["the spend cap is reached", () => h.billing.mockImplementation(async () => new Response("{}", { status: 402 })), 429, "spend_cap_exceeded"],
  ["billing answers 500", () => h.billing.mockImplementation(async () => new Response("{}", { status: 500 })), 503, "spend_cap_check_failed"],
  ["billing is unreachable", () => h.billing.mockImplementation(async () => Promise.reject(new Error("ECONNREFUSED"))), 503, "spend_cap_check_failed"],
  [
    "the token limit is used up",
    () => {
      db.reset();
      seedOrg(ORG, { limit: 10, used: 10 });
    },
    429,
    "quota_exceeded",
  ],
  [
    "there is no subscription",
    () => {
      db.reset();
      seedOrg(ORG, { subscribed: false });
    },
    429,
    "quota_exceeded",
  ],
];
const READ_FAILS: [string, () => void] = ["the database read fails", () => db.failOnce("subscription", "findUnique")];
const ALL_REFUSALS: [string, () => void][] = [...REFUSALS.map(([n, f]) => [n, f] as [string, () => void]), READ_FAILS];

describe("transcript index", () => {
  it("25 pieces reserve 1 cent once, and each piece's tokens are recorded", async () => {
    seedCall("cl-1", LONG);
    await expect(indexCallTranscript("cl-1")).resolves.toEqual({ chunks: 25 });
    expect(cents()).toEqual([1]);
    const sent = h.embed.mock.calls.reduce((n, [text]) => n + Math.ceil(text.length / 4), 0);
    expect(h.embed).toHaveBeenCalledTimes(25);
    expect(tokens()).toBe(sent);
  });

  it("the same report twice embeds once", async () => {
    seedCall("cl-1");
    await indexCallTranscript("cl-1");
    await expect(indexCallTranscript("cl-1")).resolves.toEqual({ chunks: 0 });
    expect(h.embed).toHaveBeenCalledTimes(1);
    expect(cents()).toEqual([1]);
    expect(embeddings()).toHaveLength(1);
  });

  it("reindex on purpose embeds again", async () => {
    seedCall("cl-1");
    await indexCallTranscript("cl-1");
    const res = await fetch(`${url}/transcript-search/reindex/cl-1`, { method: "POST" });
    expect(await res.json()).toEqual({ chunks: 1 });
    expect(h.embed).toHaveBeenCalledTimes(2);
    expect(embeddings()).toHaveLength(1);
  });

  it.each(ALL_REFUSALS)("%s: no request, one log line, nothing thrown", async (_n, refuse) => {
    refuse();
    seedCall("cl-1");
    await expect(indexCallTranscript("cl-1")).resolves.toEqual({ chunks: 0 });
    expect(h.embed).not.toHaveBeenCalled();
    expect(logged()).toContain("call not indexed");
    expect(logged()).not.toContain("PRIVATE");
  });

  it.each(REFUSALS)("%s: reindex says why and keeps what is there", async (_n, refuse, status, error) => {
    refuse();
    seedCall("cl-1");
    db.seed("callEmbedding", { id: "ce_old", organizationId: ORG, callLogId: "cl-1" });
    const res = await fetch(`${url}/transcript-search/reindex/cl-1`, { method: "POST" });
    expect(res.status).toBe(status);
    expect(await res.json()).toMatchObject({ error, explanation: expect.any(String) });
    expect(h.embed).not.toHaveBeenCalled();
    expect(embeddings().map((r) => r.id)).toEqual(["ce_old"]);
  });

  it("stops at the first piece Gemini fails on", async () => {
    seedCall("cl-1", LONG);
    h.embed.mockRejectedValue(new Error("boom"));
    await expect(indexCallTranscript("cl-1")).resolves.toEqual({ chunks: 0 });
    expect(h.embed).toHaveBeenCalledTimes(1);
  });

  it("a failure midway stores nothing, so the next report tries again", async () => {
    seedCall("cl-1", LONG);
    h.embed.mockImplementationOnce(async () => ({ embedding: { values: [1] } })).mockRejectedValueOnce(new Error("boom"));
    await expect(indexCallTranscript("cl-1")).resolves.toEqual({ chunks: 0 });
    expect(embeddings()).toEqual([]);
    await expect(indexCallTranscript("cl-1")).resolves.toEqual({ chunks: 25 });
  });

  it("a reindex that Gemini fails keeps what is there", async () => {
    seedCall("cl-1");
    db.seed("callEmbedding", { id: "ce_old", organizationId: ORG, callLogId: "cl-1" });
    h.embed.mockRejectedValue(new Error("boom"));
    await fetch(`${url}/transcript-search/reindex/cl-1`, { method: "POST" });
    expect(embeddings().map((r) => r.id)).toEqual(["ce_old"]);
  });

  it("replaces the old rows in one transaction", async () => {
    seedCall("cl-1");
    db.seed("callEmbedding", { id: "ce_old", organizationId: ORG, callLogId: "cl-1" });
    vi.spyOn(prisma, "$transaction").mockRejectedValue(new Error("boom"));
    await expect(indexCallTranscript("cl-1", { again: true })).resolves.toEqual({ chunks: 0 });
    expect(embeddings().map((r) => r.id)).toEqual(["ce_old"]);
  });

  it("stops at the first piece that can't be stored, without logging its words", async () => {
    seedCall("cl-1", LONG);
    db.$executeRaw = async () => Promise.reject(Object.assign(new Error(`row: ${WORDS}`), { code: "P2010" }));
    const insert = vi.spyOn(db, "$executeRaw" as never);
    await expect(indexCallTranscript("cl-1")).resolves.toEqual({ chunks: 0 });
    expect(insert).toHaveBeenCalledTimes(1);
    expect(logged()).toContain("P2010");
    expect(logged()).not.toContain("PRIVATE");
  });

  it("stops when the token limit is reached midway", async () => {
    db.reset();
    seedOrg(ORG, { limit: 400 });
    seedCall("cl-1", LONG);
    await expect(indexCallTranscript("cl-1")).resolves.toEqual({ chunks: 0 });
    expect(h.embed).toHaveBeenCalledTimes(2);
    expect(tokens()).toBe(600);
    expect(embeddings()).toEqual([]);
  });

  it("another organisation's used-up limit changes nothing", async () => {
    seedOrg("org-b", { limit: 1, used: 1 });
    seedCall("cl-b", "x", "org-b");
    seedCall("cl-a");
    await indexCallTranscript("cl-b");
    await indexCallTranscript("cl-a");
    expect(h.embed).toHaveBeenCalledTimes(1);
    expect(tokens("org-b")).toBe(1);
  });
});

describe("search during a call", () => {
  const ask = () => handleFindSimilarCalls("vapi-cl-live", { query: QUERY });
  beforeEach(() => {
    seedCall("cl-live");
    db.seed("callEmbedding", { id: "ce_a", organizationId: ORG, callLogId: "cl-1", content: "OURS" });
    db.seed("callEmbedding", { id: "ce_b", organizationId: "org-b", callLogId: "cl-2", content: "THEIRS" });
  });

  /** Runs `ask` on a fake clock and requires an answer within 2 seconds. */
  async function answerWithin2s() {
    vi.useFakeTimers();
    let answer: Awaited<ReturnType<typeof ask>> | undefined;
    void ask().then((a) => void (answer = a));
    await vi.advanceTimersByTimeAsync(2000);
    expect(answer).toBeDefined();
    return answer!;
  }

  it("finds only this organisation's calls, for 1 cent, and records the tokens", async () => {
    const answer = await ask();
    expect(answer.snippets.map((s) => s.content)).toEqual(["OURS"]);
    expect(cents()).toEqual([1]);
    expect(tokens()).toBe(Math.ceil(QUERY.length / 4));
    expect(raw[0].sql).toContain('"organizationId" = ?');
    expect(raw[0].values.slice(1, 4)).toEqual([ORG, "WON", "WON"]);
  });

  it.each(ALL_REFUSALS)("%s: an empty result and no request", async (_n, refuse) => {
    refuse();
    if (db.rows("callLog").length === 0) seedCall("cl-live");
    await expect(ask()).resolves.toMatchObject({ snippets: [] });
    expect(h.embed).not.toHaveBeenCalled();
    expect(logged()).not.toContain("PRIVATE");
  });

  it("billing hangs: answers empty within 2 seconds, without asking Gemini", async () => {
    h.billing.mockImplementation(() => new Promise(() => {}));
    await expect(answerWithin2s()).resolves.toMatchObject({ snippets: [] });
    expect(h.embed).not.toHaveBeenCalled();
  });

  it("gives billing 1 second", async () => {
    h.billing.mockImplementation(
      (_u: string, init: RequestInit) =>
        new Promise((_r, reject) => init.signal!.addEventListener("abort", () => reject(new Error("aborted")))),
    );
    const started = Date.now();
    await expect(findSimilarChunks({ organizationId: ORG, query: QUERY })).resolves.toEqual([]);
    expect(Date.now() - started).toBeLessThan(1500);
    expect(logged()).toContain("spend_cap_check_failed");
  });

  it("Gemini hangs: answers empty within 2 seconds, and a late answer is still recorded", async () => {
    let arrive!: (r: unknown) => void;
    h.embed.mockImplementation(() => new Promise((r) => void (arrive = r)));
    await expect(answerWithin2s()).resolves.toMatchObject({ snippets: [] });
    expect(tokens()).toBe(0);
    vi.useRealTimers();
    arrive({ embedding: { values: [0.1] } });
    await vi.waitFor(() => expect(tokens()).toBe(Math.ceil(QUERY.length / 4)));
  });

  it("Gemini fails after the answer was given: no unhandled rejection", async () => {
    let fail!: (e: Error) => void;
    h.embed.mockImplementation(() => new Promise((_r, reject) => void (fail = reject)));
    await answerWithin2s();
    vi.useRealTimers();
    fail(new Error("late"));
    await new Promise((r) => setTimeout(r, 20));
    expect(logged()).toContain("embed failed");
  });

  it("the database fails on the search itself: empty, not an error", async () => {
    db.onRaw(() => {
      throw new Error(`bad vector ${QUERY}`);
    });
    await expect(ask()).resolves.toMatchObject({ snippets: [] });
    expect(logged()).not.toContain("PRIVATE");
  });
});

describe("search box", () => {
  const search = () => fetch(`${url}/transcript-search?q=pricing`);

  // The fake filters rows by itself, so look at the query as well.
  it.each(["", "&outcome=WON"])("asks only for this organisation's rows (%j)", async (outcome) => {
    await fetch(`${url}/transcript-search?q=pricing${outcome}`);
    expect(raw).toHaveLength(1);
    const [before, after] = raw[0].sql.split('"organizationId" = ?');
    expect(after).toBeDefined();
    expect(raw[0].values[before.split("?").length - 1]).toBe(ORG);
  });

  it("a `k` that is no number gives the usual 10", async () => {
    expect((await fetch(`${url}/transcript-search?q=pricing&k=abc`)).status).toBe(200);
    expect(raw[0].sql).toMatch(/LIMIT \?$/);
    expect(raw[0].values.at(-1)).toBe(10);
  });

  it("answers 500 when the limit can't be read", async () => {
    db.failOnce("subscription", "findUnique");
    const res = await fetch(`${url}/transcript-search?q=pricing`, { signal: AbortSignal.timeout(2000) });
    expect(res.status).toBe(500);
    expect(h.embed).not.toHaveBeenCalled();
  });

  it("answers with the hits", async () => {
    db.seed("callEmbedding", { id: "ce_a", organizationId: ORG, callLogId: "cl-1", content: "OURS" });
    const res = await search();
    expect(res.status).toBe(200);
    expect((await res.json()).hits).toHaveLength(1);
    expect(cents()).toEqual([1]);
  });

  it.each(REFUSALS)("%s: says why, and no request", async (_n, refuse, status, error) => {
    refuse();
    const res = await search();
    expect(res.status).toBe(status);
    expect(await res.json()).toMatchObject({ error, explanation: expect.any(String) });
    expect(h.embed).not.toHaveBeenCalled();
  });
});

describe("shadow run", () => {
  beforeEach(() => {
    db.seed("promptVariant", { id: "v1", organizationId: ORG, body: "new prompt" });
    for (const n of [1, 2, 3]) seedCall(`cl-${n}`);
  });
  const start = (body: object = {}) =>
    fetch(`${url}/shadow-runs`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ variantId: "v1", ...body }),
    });
  const runs = () => db.rows("promptShadowRun");
  const finished = () => vi.waitFor(() => expect(["COMPLETED", "FAILED"]).toContain(runs()[0]?.status));

  it.each([
    [undefined, 1],
    [30, 2],
    [100, 4],
  ])("sample size %s reserves %i cents once", async (sampleSize, expected) => {
    expect((await start({ sampleSize })).status).toBe(202);
    await finished();
    expect(cents()).toEqual([expected]);
    expect(h.generate).toHaveBeenCalledTimes(3);
    expect(tokens()).toBe(300);
  });

  it.each(REFUSALS)("%s: says why, leaves no run and makes no request", async (_n, refuse, status, error) => {
    refuse();
    if (db.rows("promptVariant").length === 0) db.seed("promptVariant", { id: "v1", organizationId: ORG, body: "p" });
    const res = await start();
    expect(res.status).toBe(status);
    expect(await res.json()).toMatchObject({ error, explanation: expect.any(String) });
    expect(runs()).toEqual([]);
    expect(h.generate).not.toHaveBeenCalled();
  });

  it("an unreadable answer is recorded too", async () => {
    h.generate.mockImplementation(async () => evaluation("not json"));
    await start();
    await finished();
    expect(tokens()).toBe(300);
  });

  it("the limit reached midway: FAILED, ai_limit_reached", async () => {
    db.reset();
    seedOrg(ORG, { limit: 150 });
    db.seed("promptVariant", { id: "v1", organizationId: ORG, body: "p" });
    for (const n of [1, 2, 3]) seedCall(`cl-${n}`);
    await start();
    await finished();
    expect(h.generate).toHaveBeenCalledTimes(2);
    expect(runs()[0]).toMatchObject({ status: "FAILED", errorMessage: "ai_limit_reached" });
  });

  it("the limit can't be read midway: nothing more is sent", async () => {
    db.after("promptShadowResult", "create", () => db.failOnce("subscription", "findUnique"));
    await start();
    await vi.waitFor(() => expect(db.rows("promptShadowResult")).toHaveLength(1));
    await new Promise((r) => setTimeout(r, 20));
    expect(h.generate).toHaveBeenCalledTimes(1);
    expect(runs()[0].status).toBe("RUNNING");
  });
});

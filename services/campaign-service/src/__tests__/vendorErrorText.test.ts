// CAL-092: Google's error text can hold the whole API key or customer data. It
// reaches no log, result or stored row; status is logged.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { inspect } from "node:util";

const MARKER = "KEYMARKER-123";

const h = vi.hoisted(() => ({ fail: vi.fn(), lines: [] as unknown[], writes: [] as unknown[] }));

vi.mock("@callora/shared", () => {
  const log = (...a: unknown[]) => void h.lines.push(a);
  const write = async (args: unknown) => {
    h.writes.push(args);
    return { id: "d1" };
  };
  const call = { id: "c1", status: "COMPLETED", duration: 60, transcript: "hello", lead: { id: "l1", organizationId: "org-a" } };
  return {
    prisma: {
      callLog: { findMany: async () => Array.from({ length: 12 }, () => call), findUnique: async () => call },
      coachingDigest: { upsert: write, update: write },
      callScorecard: { upsert: write },
      $queryRawUnsafe: async () => [],
    },
    getSecret: async () => "key-1",
    logger: { info: log, warn: log, error: log, debug: log },
  };
});
vi.mock("@google/generative-ai", () => ({
  GoogleGenerativeAI: class {
    getGenerativeModel = () => ({ generateContent: h.fail });
  },
}));

import { generateDigest } from "../services/coachingAnalyzer.js";
import { scoreCall } from "../services/callScorecard.js";
import { validateGeminiKey, validateGoogleMapsKey } from "../lib/validateApiKeys.js";

const url = `https://google.test/v1?key=${MARKER}`;
const geminiError = () =>
  Object.assign(new Error(`Error fetching from ${url}: api_key:${MARKER}`), {
    cause: new Error(MARKER),
    status: 503,
    errorDetails: [{ consumer: MARKER }],
    response: { candidates: [MARKER] },
    config: { url },
  });

const text = (value: unknown) => inspect(value, { depth: 12, showHidden: true });
const realFetch = globalThis.fetch;

beforeEach(() => {
  h.lines.length = 0;
  h.writes.length = 0;
  h.fail.mockReset().mockRejectedValue(geminiError());
});
afterEach(() => void (globalThis.fetch = realFetch));

it("coaching digest: logs the status and stores a fixed reason", async () => {
  const result = await generateDigest({ organizationId: "org-a", userId: null, weekStart: new Date("2026-12-14") });
  expect(result.status).toBe("FAILED");
  expect(text(h.writes)).toContain("gemini_generation_failed");
  expect(text(h.lines)).toContain("status: 503");
  expect(text([h.lines, h.writes, result])).not.toContain(MARKER);
});

it("scorecard: logs the status and stores nothing", async () => {
  expect(await scoreCall("c1")).toEqual({ ok: false });
  expect(h.writes).toEqual([]);
  expect(text(h.lines)).toContain("status: 503");
  expect(text(h.lines)).not.toContain(MARKER);
});

it("key validation answers with fixed text", async () => {
  globalThis.fetch = vi.fn().mockRejectedValue(geminiError());
  const failed = [await validateGoogleMapsKey(MARKER), await validateGeminiKey(MARKER)];
  globalThis.fetch = vi.fn(async () => new Response(JSON.stringify({ status: `bad key ${MARKER}` })));
  const odd = await validateGoogleMapsKey("k");
  expect(odd.error).toBe("Google API returned status: unknown");
  expect(text([failed, odd])).not.toContain(MARKER);
});

it("sends the Gemini key in a header, not in the URL", async () => {
  const fake = vi.fn(async (_url: string, _init?: RequestInit) => new Response("{}"));
  globalThis.fetch = fake as unknown as typeof fetch;
  expect((await validateGeminiKey(MARKER)).valid).toBe(true);
  expect(fake.mock.calls[0][0]).not.toContain(MARKER);
  expect(fake.mock.calls[0][1]?.headers).toMatchObject({ "x-goog-api-key": MARKER });
});

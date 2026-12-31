// CAL-092: Google's error text can hold the whole API key or customer data. It
// reaches no log, result or stored row; status is logged.
import { beforeEach, expect, it, vi } from "vitest";
import { inspect } from "node:util";

const MARKER = "KEYMARKER-123";

const h = vi.hoisted(() => ({ fail: vi.fn(), lines: [] as unknown[], writes: [] as unknown[] }));
const budget = vi.hoisted(() => ({ next: async () => undefined, record: async () => undefined }));

vi.mock("@callora/shared", async () => {
  const log = (...a: unknown[]) => void h.lines.push(a);
  const write = async (args: unknown) => {
    h.writes.push(args);
    return { id: "d1" };
  };
  const call = { id: "c1", status: "COMPLETED", duration: 60, transcript: "hello", lead: { id: "l1", organizationId: "org-a" } };
  return {
    ...(await vi.importActual<object>("@callora/shared")),
    prisma: {
      calendarBooking: { findMany: async () => [] },
      callLog: { findMany: async () => Array.from({ length: 12 }, () => call), findUnique: async () => call },
      coachingDigest: { findFirst: async () => null, upsert: write, update: write },
      callScorecard: { upsert: write },
      $queryRaw: async () => [],
    },
    getSecret: async () => "key-1",
    reserveGemini: async () => budget,
    geminiTokens: () => 1,
    refusalAnswer: () => null,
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

beforeEach(() => {
  h.lines.length = 0;
  h.writes.length = 0;
  h.fail.mockReset().mockRejectedValue(geminiError());
});

it("coaching digest: logs the status and stores a fixed reason", async () => {
  const result = await generateDigest({ organizationId: "org-a", userId: null, weekStart: new Date("2026-12-14") });
  expect(result.status).toBe("FAILED");
  expect(text(h.writes)).toContain("gemini_generation_failed");
  expect(text(h.lines)).toContain("status: 503");
  expect(text([h.lines, h.writes, result])).not.toContain(MARKER);
});

it("scorecard: logs the status and stores nothing", async () => {
  expect(await scoreCall("c1", budget as never)).toEqual({ ok: false });
  expect(h.writes).toEqual([]);
  expect(text(h.lines)).toContain("status: 503");
  expect(text(h.lines)).not.toContain(MARKER);
});

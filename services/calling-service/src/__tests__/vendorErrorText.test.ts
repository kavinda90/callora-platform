// CAL-092: Google's error text can hold the whole API key or customer data. It
// reaches no log, thrown error, result or stored row; status is logged.
import { beforeEach, expect, it, vi } from "vitest";
import { inspect } from "node:util";

const MARKER = "KEYMARKER-123";

const h = vi.hoisted(() => ({ fail: vi.fn(), lines: [] as unknown[], writes: [] as unknown[] }));

vi.mock("@callora/shared", async () => {
  const phone = await (await import("./helpers/realPhone")).realPhone();
  const log = (...a: unknown[]) => void h.lines.push(a);
  const write = async (args: unknown) => void h.writes.push(args);
  return {
    ...phone,
    prisma: {
      promptShadowRun: {
        findUnique: async () => ({ id: "r1", organizationId: "org-a", variantId: "v1", daysBack: 7, sampleSize: 1 }),
        update: write,
      },
      promptShadowResult: { create: write },
      promptVariant: { findFirst: async () => ({ body: "prompt" }) },
      callLog: { findMany: async () => [{ id: "c1", transcript: "hello", lead: null }] },
      $queryRawUnsafe: async () => [],
    },
    logger: { info: log, warn: log, error: log, debug: log },
    isOrgClosed: async () => false,
    isOrgBlocked: async () => false,
    reserveGemini: async () => ({ next: async () => {}, record: async () => {} }),
    geminiTokens: () => 1,
    refusalAnswer: () => null,
  };
});
// Off for launch (transcriptSearch.test.ts); the code behind it stays tested.
vi.mock("../lib/transcriptSearch.js", () => ({ TRANSCRIPT_SEARCH_ENABLED: true }));
vi.mock("../config.js", () => ({ getServiceSecret: async () => "key-1" }));
vi.mock("@google/generative-ai", () => ({
  GoogleGenerativeAI: class {
    getGenerativeModel = () => ({ generateContent: h.fail, embedContent: h.fail });
  },
}));

import { runShadow } from "../services/promptShadow.js";
import { findSimilarChunks } from "../services/transcriptRag.js";

// CAL-174's limits are tested in geminiLimits.test.ts; this budget allows every request.
const anyBudget = { next: async () => {}, record: async () => {} } as unknown as Parameters<typeof runShadow>[1];

const url = `https://google.test/v1?key=${MARKER}`;
const geminiError = () =>
  Object.assign(new Error(`Error fetching from ${url}: api_key:${MARKER}`), {
    cause: new Error(MARKER),
    status: 429,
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

it("prompt shadow run: logs the status only", async () => {
  const result = await runShadow("r1", anyBudget);
  expect(result).toEqual({ status: "COMPLETED", total: 0 });
  expect(h.fail).toHaveBeenCalled();
  expect(text(h.lines)).toContain("status: 429");
  expect(text([h.lines, h.writes, result])).not.toContain(MARKER);
});

it("transcript search: logs the status only", async () => {
  const hits = await findSimilarChunks({ organizationId: "org-a", query: "pricing" });
  expect(hits).toEqual([]);
  expect(text(h.lines)).toContain("status: 429");
  expect(text(h.lines)).not.toContain(MARKER);
});

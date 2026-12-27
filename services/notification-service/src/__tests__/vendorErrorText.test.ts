// CAL-092: Google's error text can hold the whole API key or customer data. It
// reaches no log or result; status is logged.
import { expect, it, vi } from "vitest";
import { inspect } from "node:util";

const MARKER = "KEYMARKER-123";

const h = vi.hoisted(() => ({ fail: vi.fn(), lines: [] as unknown[] }));

vi.mock("@callora/shared", async () => {
  const log = (...a: unknown[]) => void h.lines.push(a);
  return {
    ...(await vi.importActual<object>("@callora/shared")),
    logger: { info: log, warn: log, error: log, debug: log },
    reserveGemini: async () => ({ next: async () => undefined, record: async () => undefined }),
    geminiTokens: () => 1,
  };
});
vi.mock("../config.js", () => ({ getServiceSecret: async () => "key-1" }));
vi.mock("@google/generative-ai", () => ({
  GoogleGenerativeAI: class {
    getGenerativeModel = () => ({ generateContent: h.fail });
  },
}));

import { classifyReply, generateOpener } from "../lib/coldEmailAi.js";

const url = `https://google.test/v1?key=${MARKER}`;

it("opener and reply classifier: log the status only and keep their fallbacks", async () => {
  h.fail.mockRejectedValue(
    Object.assign(new Error(`Error fetching from ${url}: api_key:${MARKER}`), {
      cause: new Error(MARKER),
      status: 401,
      errorDetails: [{ consumer: MARKER }],
      response: { candidates: [MARKER] },
      config: { url },
    }),
  );
  const opener = await generateOpener({ recipientEmail: "a@example.com", vars: { city: "Austin" } }, "org-a");
  const reply = await classifyReply("tell me more", "org-a");
  expect(opener).toBeNull();
  expect(reply).toEqual({ classification: "OTHER", summary: "tell me more" });
  expect(h.lines).toHaveLength(2);
  const logged = inspect(h.lines, { depth: 12, showHidden: true });
  expect(logged).toContain("status: 401");
  expect(inspect([h.lines, opener, reply], { depth: 12, showHidden: true })).not.toContain(MARKER);
});

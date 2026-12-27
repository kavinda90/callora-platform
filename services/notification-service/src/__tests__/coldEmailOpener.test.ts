/** CAL-169 — an opener Postgres can store: the cut never splits an emoji. */
import { describe, it, expect, vi } from "vitest";
import { generateOpener } from "../lib/coldEmailAi.js";

const h = vi.hoisted(() => ({ text: "" }));

vi.mock("@callora/shared", async () => ({
  ...(await vi.importActual<object>("@callora/shared")),
  reserveGemini: async () => ({ next: async () => undefined, record: async () => undefined }),
  geminiTokens: () => 1,
  logger: { warn: vi.fn() },
}));
vi.mock("../config.js", () => ({ getServiceSecret: async () => "fake" }));
vi.mock("@google/generative-ai", () => ({
  GoogleGenerativeAI: class {
    getGenerativeModel() {
      return { generateContent: async () => ({ response: { text: () => h.text, usageMetadata: { totalTokenCount: 1 } } }) };
    }
  },
}));

describe("generateOpener", () => {
  it("cuts at 220 characters without splitting one", async () => {
    h.text = `${"a".repeat(219)}\u{1F600}${"b".repeat(50)}`;
    const opener = await generateOpener({ recipientEmail: "x@y.test", vars: { city: "Oslo" } }, "a");
    expect(opener).toBe(`${"a".repeat(219)}\u{1F600}`);
  });
});

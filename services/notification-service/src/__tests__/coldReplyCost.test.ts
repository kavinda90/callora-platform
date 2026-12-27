/**
 * CAL-027 — real `email.received` events carry no body. Classification must incur
 * no Gemini cost for them, while the worker's stop-on-reply propagation still runs.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Job } from "bullmq";
import { reserveGemini } from "@callora/shared";
import { fakeDb } from "./helpers/fakePrisma.js";
import { classifyReply } from "../lib/coldEmailAi.js";
import { coldReplyClassify } from "../workers/coldReplyWorker.js";
import { getServiceSecret } from "../config.js";

const gemini = vi.hoisted(() => ({ generateContent: vi.fn() }));
const budget = vi.hoisted(() => ({ next: vi.fn(), record: vi.fn() }));

vi.mock("@google/generative-ai", () => ({
  GoogleGenerativeAI: class {
    getGenerativeModel() {
      return gemini;
    }
  },
}));
vi.mock("@callora/shared", async () => ({
  ...(await vi.importActual<object>("@callora/shared")),
  prisma: (await import("./helpers/fakePrisma.js")).fakeDb.client,
  reserveGemini: vi.fn(async () => budget),
  geminiTokens: () => 42,
  isOrgClosed: vi.fn(async () => false),
  logger: { warn: vi.fn() },
}));
vi.mock("../config.js", () => ({ getServiceSecret: vi.fn(async () => "gemini-test-key") }));

beforeEach(() => {
  vi.clearAllMocks();
  fakeDb.reset();
  gemini.generateContent.mockResolvedValue({
    response: {
      text: () => '{"classification":"QUESTION","summary":"asks about price"}',
      usageMetadata: { totalTokenCount: 42 },
    },
  });
});

describe("classifyReply cost guard", () => {
  it.each(["", "  \n", "\t\r\n "])("returns OTHER without calling Gemini or reserving for body %j", async (body) => {
    await expect(classifyReply(body, "org-1")).resolves.toEqual({ classification: "OTHER", summary: "" });

    expect(getServiceSecret).not.toHaveBeenCalled();
    expect(gemini.generateContent).not.toHaveBeenCalled();
    expect(reserveGemini).not.toHaveBeenCalled();
  });

  it("still classifies a non-empty body with Gemini and records the tokens for the org", async () => {
    await expect(classifyReply("How much is it?", "org-1")).resolves.toEqual({
      classification: "QUESTION",
      summary: "asks about price",
    });

    expect(gemini.generateContent).toHaveBeenCalledTimes(1);
    expect(reserveGemini).toHaveBeenCalledWith("org-1");
    expect(budget.record).toHaveBeenCalledWith(42);
  });
});

describe("cold-reply worker with an empty-body reply", () => {
  it("spends nothing, stops the org's outreach for that sender only, and marks the reply handled", async () => {
    fakeDb.seed("coldReply", {
      id: "inbound:msg_1",
      organizationId: "org-1",
      sequenceId: "seq-1",
      recipientId: "rcpt-1",
      fromEmail: "jane@prospect.test",
      bodyText: "",
      handled: false,
    });
    fakeDb.seed("coldRecipient", { id: "rcpt-1", organizationId: "org-1", email: "jane@prospect.test" });
    fakeDb.seed(
      "outreachRecipient",
      { id: "o-1", organizationId: "org-1", sequenceId: "os-1", email: "jane@prospect.test", status: "ACTIVE" },
      { id: "o-2", organizationId: "org-2", sequenceId: "os-2", email: "jane@prospect.test", status: "ACTIVE" },
    );
    fakeDb.seed("outreachSequence", { id: "os-1", stopOnReply: true }, { id: "os-2", stopOnReply: true });

    await coldReplyClassify({ data: { replyId: "inbound:msg_1" } } as Job<{ replyId: string }>);

    expect(gemini.generateContent).not.toHaveBeenCalled();
    expect(reserveGemini).not.toHaveBeenCalled();
    expect(fakeDb.rows("outreachRecipient").map((r) => r.status)).toEqual(["REPLIED", "ACTIVE"]);
    expect(fakeDb.rows("coldReply")[0]).toMatchObject({ classification: "OTHER", handled: true });
  });
});

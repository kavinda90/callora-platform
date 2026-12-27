/**
 * CAL-174 — the cold-email opener and reply classifier ask Gemini only after the
 * token limit and the spend cap have passed, and record the tokens. Real shared
 * check and `recordUsage` on a fake database; billing-service is a stubbed `fetch`.
 */
import { describe, it, expect, vi, beforeEach, afterAll } from "vitest";
import { inspect } from "node:util";
import type { Job } from "bullmq";
import { prisma } from "@callora/shared";
import { classifyReply, generateOpener } from "../lib/coldEmailAi.js";
import { coldReplyClassify } from "../workers/coldReplyWorker.js";

const h = vi.hoisted(() => ({ gemini: vi.fn(), billing: vi.fn(), lines: [] as unknown[], key: "dummy" as string | null }));

vi.mock("../../../../shared/src/prisma/index", async () => ({
  default: (await vi.importActual<any>("../../../../tests/_helpers/fake-org-db")).fakeOrgDb(),
}));
vi.mock("../../../../shared/src/observability/logger", () => {
  const log = (...a: unknown[]) => void h.lines.push(a);
  return { logger: { info: log, warn: log, error: log, debug: log } };
});
vi.mock("@callora/shared", async () => {
  const quota = await vi.importActual<any>("../../../../shared/src/quota/index");
  const check = await vi.importActual<any>("../../../../shared/src/quota/gemini");
  const log = (...a: unknown[]) => void h.lines.push(a);
  return {
    ...(await vi.importActual<object>("@callora/shared")),
    prisma: (await vi.importActual<any>("../../../../tests/_helpers/fake-org-db")).fakeOrgDb(),
    isOrgClosed: quota.isOrgClosed,
    reserveGemini: check.reserveGemini,
    geminiTokens: check.geminiTokens,
    logger: { info: log, warn: log, error: log, debug: log },
  };
});
vi.mock("../config.js", () => ({ getServiceSecret: async () => h.key }));
vi.mock("@google/generative-ai", () => ({
  GoogleGenerativeAI: class {
    getGenerativeModel() {
      return { generateContent: h.gemini };
    }
  },
}));

// The shape of tests/_helpers/fake-org-db.ts; importing its type would leave tsc's rootDir.
type Row = Record<string, any>;
interface FakeDb {
  reset(): void;
  seed(model: string, ...rows: Row[]): void;
  rows(model: string): Row[];
  failOnce(model: string, op: string, error?: Error): void;
}
const db = prisma as unknown as FakeDb;

const PRIVATE = "PRIVATE-WORDS";
const ORG = "org-a";
const now = new Date();
const periodStart = new Date(now.getFullYear(), now.getMonth(), 1);
const periodEnd = new Date(now.getFullYear(), now.getMonth() + 1, 1);

function seedOrg({ limit = 1000 as number | null, used = 0, subscribed = true } = {}) {
  db.seed("plan", { id: "plan-a", maxGeminiTokensPerMonth: limit });
  db.seed("organization", { id: ORG, gdprDeletedAt: null, status: "ACTIVE" });
  if (subscribed) db.seed("subscription", { id: "sub-a", organizationId: ORG, planId: "plan-a" });
  db.seed("usageRecord", { id: "usage-a", organizationId: ORG, periodStart, periodEnd, aiTokens: used });
}
const tokens = () => db.rows("usageRecord")[0]?.aiTokens;
const answer = (text: () => string) => ({ response: { text, usageMetadata: { totalTokenCount: 12 } } });
const says = (classification: string) => answer(() => JSON.stringify({ classification, summary: "s" }));
const opener = () => generateOpener({ recipientEmail: "jane@x.test", vars: { city: PRIVATE } }, ORG);
const reply = `How much is it? ${PRIVATE}`;
const fallback = { classification: "OTHER", summary: reply };

beforeEach(() => {
  db.reset();
  h.lines.length = 0;
  h.gemini.mockReset().mockResolvedValue(says("QUESTION"));
  h.billing.mockReset().mockResolvedValue(new Response("{}"));
  vi.stubGlobal("fetch", h.billing);
});
afterAll(() => void vi.unstubAllGlobals());

const REFUSALS: [string, () => void][] = [
  ["the spend cap is reached", () => (seedOrg(), h.billing.mockResolvedValue(new Response("{}", { status: 402 })))],
  ["billing is unreachable", () => (seedOrg(), h.billing.mockRejectedValue(new Error(PRIVATE)))],
  ["billing answers 500", () => (seedOrg(), h.billing.mockResolvedValue(new Response("{}", { status: 500 })))],
  ["the token limit is used up", () => seedOrg({ limit: 100, used: 100 })],
  ["there is no subscription", () => seedOrg({ subscribed: false })],
  ["the database read fails", () => (seedOrg(), db.failOnce("subscription", "findUnique", new Error(PRIVATE)))],
];

describe.each(REFUSALS)("when %s", (_why, arrange) => {
  it("sends without an opener and without asking Gemini", async () => {
    arrange();
    await expect(opener()).resolves.toBeNull();
    expect(h.gemini).not.toHaveBeenCalled();
    expect(inspect(h.lines, { depth: 6 })).not.toContain(PRIVATE);
  });

  it("leaves an ordinary reply as OTHER without asking Gemini", async () => {
    arrange();
    await expect(classifyReply(reply, ORG)).resolves.toEqual(fallback);
    expect(h.gemini).not.toHaveBeenCalled();
    expect(inspect(h.lines, { depth: 6 })).not.toContain(PRIVATE);
  });

  it("still sees an opt-out", async () => {
    arrange();
    await expect(classifyReply("please remove me", ORG)).resolves.toMatchObject({ classification: "UNSUBSCRIBE" });
    expect(h.gemini).not.toHaveBeenCalled();
  });
});

describe("when the check passes", () => {
  it.each([
    ["the opener", opener],
    ["the classifier", () => classifyReply(reply, ORG)],
  ])("%s reserves one cent, then records the tokens", async (_what, run) => {
    seedOrg();
    h.gemini.mockImplementation(async () => {
      expect(h.billing).toHaveBeenCalledTimes(1);
      return says("QUESTION");
    });
    await run();
    expect(JSON.parse(h.billing.mock.calls[0][1].body)).toEqual({ orgId: ORG, costCents: 1 });
    expect(h.gemini).toHaveBeenCalledTimes(1);
    expect(tokens()).toBe(12);
  });

  it.each([
    ["the opener", opener],
    ["the classifier", () => classifyReply(reply, ORG)],
  ])("%s records above the limit too", async (_what, run) => {
    seedOrg({ limit: 100, used: 99 });
    await run();
    expect(tokens()).toBe(111);
  });

  const blocked = () => {
    throw new Error(PRIVATE);
  };
  it.each([
    ["a blocked opener", blocked, opener, ""],
    ["a blocked classification", blocked, () => classifyReply(reply, ORG), fallback],
    ["an unreadable classification", () => PRIVATE, () => classifyReply(reply, ORG), fallback],
  ])("records %s", async (_what, text, run, result) => {
    seedOrg();
    h.gemini.mockResolvedValue(answer(text));
    await expect(run()).resolves.toEqual(result);
    expect(tokens()).toBe(12);
    expect(inspect(h.lines, { depth: 6 })).not.toContain(PRIVATE);
  });

  it("falls back when Gemini fails", async () => {
    seedOrg();
    h.gemini.mockRejectedValue(new Error(PRIVATE));
    await expect(classifyReply(reply, ORG)).resolves.toEqual(fallback);
    expect(tokens()).toBe(0);
  });

  const loose = "Interested, but I don't want to get locked into a long contract.";

  it("lets Gemini's answer stand over a loose phrase", async () => {
    seedOrg();
    h.gemini.mockResolvedValue(says("INTERESTED"));
    await expect(classifyReply(loose, ORG)).resolves.toMatchObject({ classification: "INTERESTED" });
  });

  it.each([
    ["fails", () => h.gemini.mockRejectedValue(new Error("down"))],
    ["gives text that isn't JSON", () => h.gemini.mockResolvedValue(answer(() => "no idea"))],
    ["gives a class we don't know", () => h.gemini.mockResolvedValue(says("MAYBE"))],
  ])("decides by a loose phrase when Gemini %s", async (_what, arrange) => {
    seedOrg();
    arrange();
    await expect(classifyReply(loose, ORG)).resolves.toEqual({ classification: "UNSUBSCRIBE", summary: loose });
  });

  it("decides by a loose phrase when the spend cap is reached", async () => {
    seedOrg();
    h.billing.mockResolvedValue(new Response("{}", { status: 402 }));
    await expect(classifyReply(loose, ORG)).resolves.toMatchObject({ classification: "UNSUBSCRIBE" });
    expect(h.gemini).not.toHaveBeenCalled();
  });

  it("decides by a loose phrase without a Gemini key", async () => {
    h.key = null;
    try {
      expect((await classifyReply("This is spam, stop", ORG)).classification).toBe("UNSUBSCRIBE");
    } finally {
      h.key = "dummy";
    }
    expect(h.gemini).not.toHaveBeenCalled();
  });

  it("doesn't let Gemini overrule an opt-out", async () => {
    seedOrg();
    h.gemini.mockResolvedValue(says("INTERESTED"));
    await expect(classifyReply("Great pricing, but stop emailing me.", ORG)).resolves.toMatchObject({
      classification: "UNSUBSCRIBE",
    });
  });

  it("still takes Gemini's UNSUBSCRIBE for words the list lacks", async () => {
    seedOrg();
    h.gemini.mockResolvedValue(says("UNSUBSCRIBE"));
    await expect(classifyReply("Enough now.", ORG)).resolves.toMatchObject({ classification: "UNSUBSCRIBE" });
  });
});

describe("the reply worker with billing down", () => {
  const run = async (bodyText: string) => {
    seedOrg();
    h.billing.mockRejectedValue(new Error("down"));
    db.seed("coldReply", {
      id: "r-1", organizationId: ORG, sequenceId: "seq-1", recipientId: "rcpt-1",
      fromEmail: "jane@x.test", bodyText, handled: false,
    });
    db.seed("coldRecipient", { id: "rcpt-1", organizationId: ORG, email: "jane@x.test", status: "REPLIED" });
    db.seed("coldSequence", { id: "seq-1", organizationId: ORG, totalUnsubscribed: 0 });
    await coldReplyClassify({ data: { replyId: "r-1" } } as Job<{ replyId: string }>);
    return db.rows("coldReply")[0].classification;
  };

  it("suppresses the sender who asks to be removed", async () => {
    await expect(run("please remove me")).resolves.toBe("UNSUBSCRIBE");
    expect(db.rows("emailSuppression")).toEqual([
      expect.objectContaining({ email: "jane@x.test", organizationId: ORG, reason: "UNSUBSCRIBED" }),
    ]);
    expect(db.rows("coldRecipient")[0].status).toBe("UNSUBSCRIBED");
  });

  it("suppresses nobody for an ordinary reply", async () => {
    await expect(run("How much is it?")).resolves.toBe("OTHER");
    expect(db.rows("emailSuppression")).toEqual([]);
  });
});

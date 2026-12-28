/**
 * CAL-181 — an opt-out in a reply to a cold email is never lost: it is saved for
 * both addresses, stops everything, survives a failed write, and counts once.
 */
import { waitForReply } from "../lib/unreadReply.js";
import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Job } from "bullmq";
import { fakeDb } from "./helpers/fakePrisma.js";
import { coldReplyClassify } from "../workers/coldReplyWorker.js";
import { coldReplyQueue } from "../lib/queue.js";

vi.mock("ioredis", () => ({ Redis: class { on() {} } }));
vi.mock("bullmq", () => ({ Queue: class { constructor(public name: string, public opts: unknown) {} } }));
const other = vi.hoisted(() => ({ create: vi.fn(async () => ({ id: "new" })), findFirst: vi.fn(async () => null) }));
const gemini = vi.hoisted(() => ({ answer: "OTHER", asked: [] as string[] }));
vi.mock("@google/generative-ai", () => ({
  GoogleGenerativeAI: class {
    getGenerativeModel() {
      return {
        generateContent: async (prompt: string) => (gemini.asked.push(prompt), {
          response: { text: () => JSON.stringify({ classification: gemini.answer, summary: "s" }), usageMetadata: {} },
        }),
      };
    }
  },
}));
vi.mock("@callora/shared", async () => {
  const { fakeDb } = await import("./helpers/fakePrisma.js");
  const crm = { contact: other, lead: other, task: other, deal: other };
  return {
    ...(await vi.importActual<object>("@callora/shared")),
  prisma: {
    ...fakeDb.client,
    ...crm,
    $transaction: (work: (tx: unknown) => Promise<unknown>) => fakeDb.client.$transaction((tx) => work({ ...tx, ...crm })),
  },
  reserveGemini: vi.fn(async () => ({ next: vi.fn(), record: vi.fn() })),
  geminiTokens: () => 1,
  isOrgClosed: vi.fn(async () => false),
  logger: { warn: vi.fn() },
  };
});
vi.mock("../config.js", () => ({ getServiceSecret: vi.fn(async () => "gemini-test-key") }));

const US = "jane@prospect.test";
const ALIAS = "jane.doe@private.test";
function seed(reply: Record<string, unknown> = {}, status = "REPLIED") {
  fakeDb.seed("coldReply", {
    id: "r1", organizationId: "org-1", sequenceId: "seq-1", recipientId: "rcpt-1", sendId: "send-1",
    fromEmail: ALIAS, subject: "Re: Stop losing leads", bodyText: "", classification: "OTHER", handled: false, ...reply,
  });
  fakeDb.seed("coldRecipient", { id: "rcpt-1", organizationId: "org-1", email: US, status });
  fakeDb.seed("coldSequence", { id: "seq-1", totalUnsubscribed: 0 });
  fakeDb.seed("coldSend", { id: "send-1", subject: "Stop losing leads" });
}
const run = (late?: boolean, paused = late === undefined ? undefined : !late) =>
  coldReplyClassify({ data: { replyId: "r1", late, paused } } as unknown as Job<{ replyId: string }>);
const suppressed = () => fakeDb.rows("emailSuppression").map((r) => [r.email, r.organizationId, r.reason]);
const person = () => fakeDb.rows("coldRecipient")[0];
const BOTH = [[US, "org-1", "UNSUBSCRIBED"], [ALIAS, "org-1", "UNSUBSCRIBED"]];

beforeEach(() => {
  vi.clearAllMocks();
  fakeDb.reset();
  gemini.answer = "OTHER";
  gemini.asked = [];
});

describe("an opt-out", () => {
  it.each([
    ["ends the wait for the reply, but only once it is saved", false],
    ["doesn't end a wait for good", true],
  ])("%s (CAL-031)", async (_what, forGood) => {
    seed({ bodyText: "please remove me" });
    const { id, organizationId } = fakeDb.rows("coldReply")[0] as { id: string; organizationId: string };
    await waitForReply(id, organizationId, "jane@prospect.test", forGood);
    const end = () => fakeDb.rows("resendWebhookEvent")[0].processedAt as Date | null;
    fakeDb.failOnce("coldRecipient", "updateMany", "down");
    await expect(run(true)).rejects.toThrow();
    if (!forGood) expect(end()!.getTime()).toBeGreaterThan(Date.now() + 3_600_000);
    await run(true);
    expect(suppressed()).toEqual(BOTH);
    if (forGood) expect(end()).toBeNull();
    else expect(end()!.getTime()).toBeLessThanOrEqual(Date.now());
  });

  it.each([
    ["in the text", { bodyText: "please remove me" }],
    ["in the subject, with no text", { subject: "unsubscribe" }],
    ["in the subject, next to other text", { subject: "Unsubscribe", bodyText: "Sent from my phone" }],
    ["in French", { bodyText: "Désabonnez-moi" }],
  ])("%s, also as a late reply: both addresses", async (_where, reply) => {
    seed(reply, "COMPLETED");
    await run(true);
    expect(suppressed()).toEqual(BOTH);
    expect(person().status).toBe("UNSUBSCRIBED");
    expect(fakeDb.rows("coldReply")[0]).toMatchObject({ handled: true, classification: "UNSUBSCRIBE" });
  });

  it("isn't read into our own subject", async () => {
    seed();
    await run(false);
    expect(suppressed()).toEqual([]);
  });

  it("never weakens a complaint", async () => {
    seed({ bodyText: "remove me" });
    fakeDb.seed("emailSuppression", { email: US, organizationId: "org-1", reason: "COMPLAINED", source: "RESEND" });
    await run(false);
    expect(suppressed()).toContainEqual([US, "org-1", "COMPLAINED"]);
  });

  it.each([
    ["emailSuppression", "create"],
    ["coldRecipient", "updateMany"],
    ["outreachRecipient", "findMany"],
    ["outreachRecipient", "updateMany"],
  ] as const)("survives a failed %s.%s: the job runs again, and all of it counts once", async (model, method) => {
    seed({ bodyText: "remove me" });
    fakeDb.seed("outreachRecipient", { id: "o1", organizationId: "org-1", sequenceId: "os", email: US, status: "ACTIVE" });
    fakeDb.seed("outreachSequence", { id: "os", stopOnReply: false, totalReplied: 0 });
    fakeDb.failOnce(model, method);
    await expect(run(false)).rejects.toThrow();
    expect(fakeDb.rows("coldReply")[0].handled).toBe(false);
    await run(false);
    expect(suppressed()).toEqual(BOTH);
    expect(fakeDb.rows("coldSequence")[0].totalUnsubscribed).toBe(1);
    expect(fakeDb.rows("outreachSequence")[0].totalReplied).toBe(1);
    expect(fakeDb.rows("coldReply")[0].handled).toBe(true);
  });

  it("Gemini is asked once: a second try keeps its answer", async () => {
    gemini.answer = "UNSUBSCRIBE";
    seed({ bodyText: "Enough now." });
    fakeDb.failOnce("emailSuppression", "create");
    await expect(run(false)).rejects.toThrow();
    gemini.answer = "OTHER";
    await run(false);
    expect(suppressed()).toEqual(BOTH);
    expect(gemini.asked).toHaveLength(1);
  });

  it("is carried out even when Gemini's answer can't be saved first", async () => {
    gemini.answer = "UNSUBSCRIBE";
    seed({ bodyText: "Enough now." });
    fakeDb.failOnce("coldReply", "update");
    await run(false);
    expect(suppressed()).toEqual(BOTH);
    expect(fakeDb.rows("coldReply")[0]).toMatchObject({ classification: "UNSUBSCRIBE", handled: true, classifiedAt: expect.any(Date) });
  });

  it("written next to our subject counts, and Gemini sees the sender's part", async () => {
    seed({ subject: "Unsubscribe Re: Stop losing leads" });
    await run(false);
    expect(suppressed()).toEqual(BOTH);
    fakeDb.reset();
    seed({ subject: "Opt out - Re: Stop losing leads", bodyText: "Sent from my phone" });
    await run(false);
    expect(gemini.asked[0]).toContain("Subject: opt out\n");
  });

  it("after many replies in a day: no Gemini, and only the address we wrote to is blocked", async () => {
    seed({ bodyText: "This is spam, stop", receivedAt: new Date() });
    for (let i = 0; i < 5; i++) fakeDb.seed("coldReply", { id: `m${i}`, recipientId: "rcpt-1", receivedAt: new Date(Date.now() - 60_000) });
    await run(true);
    expect(gemini.asked).toEqual([]);
    expect(suppressed()).toEqual([BOTH[0]]);
  });

  it("the limit also holds when the replies are read days later (CAL-216)", async () => {
    const then = (minutes: number) => new Date(Date.now() - 48 * 3_600_000 + minutes * 60_000);
    seed({ bodyText: "Which price?", receivedAt: then(9) });
    for (let i = 0; i < 5; i++) fakeDb.seed("coldReply", { id: `m${i}`, recipientId: "rcpt-1", receivedAt: then(i) });
    await run(true);
    expect(gemini.asked).toEqual([]);
  });

  it("the job is tried for hours", () => {
    expect((coldReplyQueue as unknown as { opts: { defaultJobOptions: unknown } }).opts.defaultJobOptions).toMatchObject({
      attempts: 10,
      backoff: { type: "exponential", delay: 30_000 },
    });
  });
});

describe("outreach sequences", () => {
  const STATUSES = ["PENDING", "ACTIVE", "PAUSED", "UNKNOWN", "BOOKED", "COMPLETED"];
  beforeEach(() => {
    STATUSES.forEach((status) =>
      fakeDb.seed("outreachRecipient", { id: status, organizationId: "org-1", sequenceId: "off", email: US, status }),
    );
    fakeDb.seed("outreachRecipient",
      { id: "on", organizationId: "org-1", sequenceId: "on", email: US, status: "ACTIVE" },
      { id: "alias", organizationId: "org-1", sequenceId: "on", email: ALIAS, status: "ACTIVE" },
      { id: "org-2", organizationId: "org-2", sequenceId: "on", email: US, status: "ACTIVE" },
    );
    fakeDb.seed("outreachSequence", { id: "off", stopOnReply: false }, { id: "on", stopOnReply: true });
  });
  const statuses = () => Object.fromEntries(fakeDb.rows("outreachRecipient").map((r) => [r.id, r.status]));

  it("an opt-out stops them all, whatever stopOnReply says, in this organisation only", async () => {
    seed({ bodyText: "remove me" });
    await run(false);
    expect(statuses()).toEqual({
      PENDING: "UNSUBSCRIBED", ACTIVE: "UNSUBSCRIBED", PAUSED: "UNSUBSCRIBED", UNKNOWN: "UNSUBSCRIBED",
      BOOKED: "BOOKED", COMPLETED: "COMPLETED", on: "UNSUBSCRIBED", alias: "UNSUBSCRIBED", "org-2": "ACTIVE",
    });
  });

  it("another reply stops the person we wrote to where stopOnReply is on, never whoever From names (CAL-040)", async () => {
    seed({ bodyText: "Which price?" });
    await run(false);
    expect(statuses()).toMatchObject({ ACTIVE: "ACTIVE", on: "REPLIED", alias: "ACTIVE", "org-2": "ACTIVE" });
  });
});

describe("a late reply only counts as an opt-out", () => {
  it.each([[true, 0], [false, 2], [undefined, 2]])("interested, late=%s: %i new task and deal", async (late, made) => {
    gemini.answer = "INTERESTED";
    seed({ bodyText: "Tell me more" });
    other.findFirst.mockResolvedValue({ id: "c1" } as never);
    await run(late);
    expect(other.create).toHaveBeenCalledTimes(made);
    expect(fakeDb.rows("coldReply")[0]).toMatchObject({ handled: true, ...(made && { taskId: "new", dealId: "new" }) });
  });

  it("the deal's contact is looked up at the organisation that got the reply", async () => {
    gemini.answer = "INTERESTED";
    seed({ bodyText: "Tell me more" });
    other.findFirst.mockResolvedValue({ id: "c1" } as never);
    await run(false);
    const asked = (other.findFirst.mock.calls as unknown as [{ where: object }][]).map(([query]) => query.where);
    expect(asked).toContainEqual({ organizationId: "org-1", email: expect.any(String) });
    for (const where of asked) expect(where).toMatchObject({ organizationId: "org-1" });
  });

  it("the task, the deal and handled are one transaction", async () => {
    gemini.answer = "INTERESTED";
    seed({ bodyText: "Tell me more" });
    other.findFirst.mockResolvedValue({ id: "c1" } as never);
    other.create.mockRejectedValueOnce(new Error("away"));
    await expect(run(false)).rejects.toThrow("away");
    expect(fakeDb.rows("coldReply")[0].handled).toBe(false);
    expect(fakeDb.client.$transaction).toHaveBeenCalledTimes(1);
  });

  it("two jobs for one reply make one task and one deal (CAL-216)", async () => {
    gemini.answer = "INTERESTED";
    seed({ bodyText: "Tell me more" });
    other.findFirst.mockResolvedValue({ id: "c1" } as never);
    await Promise.all([run(false), run()]);
    expect(other.create).toHaveBeenCalledTimes(2);
    expect(fakeDb.rows("coldReply")[0]).toMatchObject({ handled: true, taskId: "new", dealId: "new" });
  });

  it("a reply whose recipient is gone still blocks the address we wrote to", async () => {
    seed({ recipientId: "gone", bodyText: "remove me" });
    fakeDb.client.coldSend.findUnique.mockImplementation((async () => ({ subject: "Hi", email: US })) as never);
    await run(true);
    expect(suppressed()).toEqual([BOTH[0]]);
    expect(fakeDb.rows("coldReply")[0].handled).toBe(true);
  });

  it("out of office doesn't undo a stop on click", async () => {
    gemini.answer = "OOO";
    seed({ bodyText: "I am away" });
    fakeDb.client.coldSequence.findUnique.mockImplementation((async () => ({ stopOnClick: true })) as never);
    fakeDb.seed("coldSend", { id: "s0", recipientId: "rcpt-1", clickedAt: new Date() });
    await run(false);
    expect(person().status).toBe("REPLIED");
  });

  it.each([
    ["resumes what this reply paused", false, "REPLIED", [], "ACTIVE"],
    ["starts nothing again when late", true, "REPLIED", [], "REPLIED"],
    ["starts nothing again when unknown", undefined, "REPLIED", [], "REPLIED"],
    ["starts nothing after a real answer", false, "REPLIED", ["QUESTION"], "REPLIED"],
    ["resumes after another automatic answer", false, "REPLIED", ["OOO"], "ACTIVE"],
    ["never touches a finished person", true, "COMPLETED", [], "COMPLETED"],
  ])("out of office %s", async (_what, late, status, earlier, expected) => {
    gemini.answer = "OOO";
    seed({ bodyText: "I am away" }, status);
    earlier.forEach((classification, i) => fakeDb.seed("coldReply", { id: `e${i}`, recipientId: "rcpt-1", classification }));
    await run(late);
    expect(person().status).toBe(expected);
    expect(Boolean(person().nextSendAt)).toBe(expected === "ACTIVE");
  });
});

/**
 * CAL-027 — Resend inbound webhook (/api/cold-email/inbound/resend): Svix
 * signature, svix-id idempotency, retry safety after partial failure and org
 * attribution of replies.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import crypto from "node:crypto";
import express from "express";
import { fakeDb } from "./helpers/fakePrisma.js";
import { deliver, nowSeconds, svixHeaders, toSecret, EMAIL_KEY, INBOUND_KEY } from "./helpers/svix.js";
import { getServiceSecret } from "../config.js";
import { coldReplyQueue } from "../lib/queue.js";
import inboundRouter from "../routes/coldEmailInbound.js";

vi.mock("@callora/shared", async () => ({ prisma: (await import("./helpers/fakePrisma.js")).fakeDb.client }));
vi.mock("../config.js", () => ({ getServiceSecret: vi.fn() }));
vi.mock("../lib/queue.js", () => ({ coldReplyQueue: { add: vi.fn() } }));

const PATH = "/api/cold-email/inbound/resend";
const SECRETS: Record<string, string> = {
  RESEND_WEBHOOK_SECRET: toSecret(EMAIL_KEY),
  RESEND_INBOUND_SECRET: toSecret(INBOUND_KEY),
};
const SVIX_ID = "msg_in_1";
const REPLY_ID = `inbound:${SVIX_ID}`;
const JOB_ID = `classify-inbound-${SVIX_ID}`;

const app = express();
app.use("/api/cold-email/inbound", inboundRouter);

/** Real `email.received` shape: metadata only, no body or headers. */
function payload(data: Record<string, unknown> = {}, type = "email.received"): string {
  return JSON.stringify({
    type,
    created_at: "2026-11-28T10:00:00.000Z",
    data: {
      email_id: "inbound-email-1",
      from: "Jane <Jane@Prospect.test>",
      to: ["replies@acme.test"],
      subject: "Re: hello",
      message_id: "<abc@mail.prospect.test>",
      ...data,
    },
  });
}

const send = (body = payload(), id = SVIX_ID) =>
  deliver(app, PATH, body, svixHeaders(body, { key: INBOUND_KEY, id }));

const recipient = (overrides: Record<string, unknown> = {}) => ({
  id: "rcpt-1",
  sequenceId: "seq-1",
  organizationId: "org-1",
  email: "jane@prospect.test",
  status: "ACTIVE",
  nextSendAt: new Date("2026-12-01T00:00:00Z"),
  updatedAt: 100,
  ...overrides,
});

function seedSequence(stopOnReply = true) {
  fakeDb.seed("coldRecipient", recipient());
  fakeDb.seed("coldSequence", { id: "seq-1", stopOnReply, totalReplied: 0 });
}

const replies = () => fakeDb.rows("coldReply");
const totalReplied = () => fakeDb.rows("coldSequence")[0].totalReplied;
const processedAt = (id = REPLY_ID) => fakeDb.rows("resendWebhookEvent").find((e) => e.id === id)?.processedAt;
const queueAdd = vi.mocked(coldReplyQueue.add);

let errorLog: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  vi.clearAllMocks();
  fakeDb.reset();
  queueAdd.mockReset();
  vi.mocked(getServiceSecret).mockImplementation(async (name) => SECRETS[name]);
  errorLog = vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => {
  errorLog.mockRestore();
});

describe("a valid email.received delivery", () => {
  it("stores one reply under the recipient's org and queues classification", async () => {
    seedSequence();
    const res = await send();

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ received: true, matched: true, replyId: REPLY_ID });
    expect(fakeDb.client.coldReply.create).toHaveBeenCalledTimes(1);
    expect(replies()).toEqual([
      expect.objectContaining({
        id: REPLY_ID,
        fromEmail: "jane@prospect.test",
        organizationId: "org-1",
        sequenceId: "seq-1",
        recipientId: "rcpt-1",
        subject: "Re: hello",
        bodyText: "",
      }),
    ]);
    expect(queueAdd).toHaveBeenCalledTimes(1);
    expect(queueAdd).toHaveBeenCalledWith("classify", { replyId: REPLY_ID }, { jobId: JOB_ID });
    expect(processedAt()).toBeInstanceOf(Date);
    expect(getServiceSecret).toHaveBeenCalledWith("RESEND_INBOUND_SECRET");
  });

  it("pauses the recipient and counts the reply when the sequence stops on reply", async () => {
    seedSequence(true);
    await send();

    expect(fakeDb.rows("coldRecipient")[0]).toMatchObject({ status: "REPLIED", nextSendAt: null });
    expect(totalReplied()).toBe(1);
    expect(fakeDb.client.$transaction).toHaveBeenCalledTimes(1);
  });

  it("stores the reply but leaves the recipient running when stopOnReply is off", async () => {
    seedSequence(false);
    await send();

    expect(replies()).toHaveLength(1);
    expect(fakeDb.rows("coldRecipient")[0].status).toBe("ACTIVE");
    expect(totalReplied()).toBe(0);
  });

  it("never puts ':' in the BullMQ job id, even if the svix-id has one", async () => {
    seedSequence();
    await send(payload(), "msg:with:colons");

    const jobId = queueAdd.mock.calls[0][2]?.jobId;
    expect(jobId).toBe("classify-inbound-msg-with-colons");
    expect(jobId).not.toContain(":");
  });

  it("takes the address in the final angle brackets, not one hidden in the display name", async () => {
    seedSequence();
    fakeDb.seed("coldRecipient", recipient({ id: "rcpt-victim", organizationId: "org-2", email: "victim@other.test" }));

    await send(payload({ from: '"<victim@other.test>" <Jane@Prospect.test>' }));

    expect(replies()).toEqual([expect.objectContaining({ fromEmail: "jane@prospect.test", organizationId: "org-1" })]);
  });

  it("accepts a bare from address", async () => {
    seedSequence();
    await send(payload({ from: "JANE@prospect.test" }));
    expect(replies()[0].fromEmail).toBe("jane@prospect.test");
  });

  it("returns 400 for a delivery with no from address", async () => {
    seedSequence();
    const res = await send(payload({ from: "" }));
    expect(res.status).toBe(400);
    expect(replies()).toEqual([]);
    expect(queueAdd).not.toHaveBeenCalled();
  });

  it("prefers the In-Reply-To thread over the sender address", async () => {
    seedSequence();
    fakeDb.seed("coldRecipient", recipient({ id: "rcpt-thread", sequenceId: "seq-2", email: "other@prospect.test" }));
    fakeDb.seed("coldSequence", { id: "seq-2", stopOnReply: true, totalReplied: 0 });
    fakeDb.seed("coldSend", { id: "send-2", providerMessageId: "prov-2", recipientId: "rcpt-thread" });

    await send(payload({ headers: { "in-reply-to": "<prov-2@resend.dev>" } }));

    expect(replies()).toEqual([expect.objectContaining({ recipientId: "rcpt-thread", sendId: "send-2" })]);
  });
});

describe("tenant isolation", () => {
  it("takes the org from the matched recipient and ignores any org named in the payload", async () => {
    seedSequence();
    const body = JSON.stringify({
      ...(JSON.parse(payload({ organizationId: "org-2", sequenceId: "seq-2", recipientId: "rcpt-2" })) as object),
      organizationId: "org-2",
    });

    await send(body);

    expect(replies()).toEqual([
      expect.objectContaining({ organizationId: "org-1", sequenceId: "seq-1", recipientId: "rcpt-1" }),
    ]);
  });

  // BUG (follow-up F3): the sender-address fallback searches every org and picks the
  // most recently updated recipient, so the `to` mailbox is ignored. Must be fixed
  // before F1 exposes this route in production. Remove `.fails` when it is.
  it.fails("attaches a reply to the org that owns the mailbox it was sent to", async () => {
    fakeDb.seed(
      "coldRecipient",
      recipient({ id: "rcpt-a", organizationId: "org-a", sequenceId: "seq-a", updatedAt: 100 }),
      recipient({ id: "rcpt-b", organizationId: "org-b", sequenceId: "seq-b", updatedAt: 200 }),
    );
    fakeDb.seed("coldSequence", { id: "seq-a", stopOnReply: true }, { id: "seq-b", stopOnReply: true });
    fakeDb.seed("coldEmailSender", { id: "sender-a", organizationId: "org-a", email: "replies@acme.test" });

    await send(payload({ to: ["replies@acme.test"] }));

    expect(replies()[0].organizationId).toBe("org-a");
  });
});

describe("idempotency on svix-id", () => {
  it("looks the event up under the inbound: prefix", async () => {
    seedSequence();
    await send();
    expect(fakeDb.client.resendWebhookEvent.findUnique).toHaveBeenCalledWith({ where: { id: REPLY_ID } });
  });

  it("acknowledges a retry of a processed delivery without storing, counting or queueing again", async () => {
    seedSequence(false);
    await send();
    const retry = await send();

    expect(retry.status).toBe(200);
    expect(retry.body).toMatchObject({ idempotent: true });
    expect(replies()).toHaveLength(1);
    expect(fakeDb.client.coldReply.create).toHaveBeenCalledTimes(1);
    expect(queueAdd).toHaveBeenCalledTimes(1);
  });

  it("does nothing for an event already marked processed", async () => {
    seedSequence();
    fakeDb.seed("resendWebhookEvent", { id: REPLY_ID, type: "email.received", processedAt: new Date() });
    const res = await send();

    expect(res.body).toMatchObject({ idempotent: true });
    expect(fakeDb.writes()).toEqual([]);
    expect(queueAdd).not.toHaveBeenCalled();
  });

  it("is not blocked by the same svix-id processed on the email-events route", async () => {
    seedSequence();
    fakeDb.seed("resendWebhookEvent", { id: `email:${SVIX_ID}`, type: "email.received", processedAt: new Date() });
    const res = await send();

    expect(res.body).toMatchObject({ matched: true });
    expect(replies()).toHaveLength(1);
  });

  it("stores a separate reply for a different svix-id", async () => {
    seedSequence(false);
    await send(payload(), "msg_in_1");
    await send(payload(), "msg_in_2");
    expect(replies().map((r) => r.id)).toEqual(["inbound:msg_in_1", "inbound:msg_in_2"]);
  });
});

describe("other event types", () => {
  it.each(["email.delivered", "email.bounced", "email.sent"])("ignores %s and marks it processed", async (type) => {
    seedSequence();
    const res = await send(payload({}, type));

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ received: true, ignored: true });
    expect(replies()).toEqual([]);
    expect(fakeDb.rows("coldRecipient")[0].status).toBe("ACTIVE");
    expect(queueAdd).not.toHaveBeenCalled();
    expect(processedAt()).toBeInstanceOf(Date);
  });
});

describe("unmatched sender", () => {
  it("returns matched: false and marks the event processed", async () => {
    seedSequence();
    const res = await send(payload({ from: "stranger@nowhere.test" }));

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ received: true, matched: false });
    expect(replies()).toEqual([]);
    expect(queueAdd).not.toHaveBeenCalled();
    expect(processedAt()).toBeInstanceOf(Date);
  });

  it.each(["REPLIED", "BOUNCED", "UNSUBSCRIBED"])("does not fall back to a %s recipient", async (status) => {
    fakeDb.seed("coldRecipient", recipient({ status }));
    const res = await send();

    expect(res.body).toMatchObject({ matched: false });
    expect(replies()).toEqual([]);
  });
});

describe("rejected deliveries", () => {
  beforeEach(() => seedSequence());

  const rejected: Array<[string, (body: string) => Record<string, string>]> = [
    ["no signature headers", () => ({})],
    ["a different key", (body) => svixHeaders(body, { key: Buffer.from("attacker-key-0123456789") })],
    ["the email-events route's secret", (body) => svixHeaders(body, { key: EMAIL_KEY })],
    ["a timestamp 10 minutes old", (body) => svixHeaders(body, { key: INBOUND_KEY, timestamp: nowSeconds() - 600 })],
    ["a timestamp 10 minutes ahead", (body) => svixHeaders(body, { key: INBOUND_KEY, timestamp: nowSeconds() + 600 })],
    ["a signature over a different body", () => svixHeaders(payload({ subject: "x" }), { key: INBOUND_KEY })],
    ...["svix-id", "svix-timestamp", "svix-signature"].map(
      (name): [string, (body: string) => Record<string, string>] => [
        `a missing ${name}`,
        (body) => {
          const headers = svixHeaders(body, { key: INBOUND_KEY });
          delete headers[name];
          return headers;
        },
      ],
    ),
    ["a legacy resend-signature hex only", (body) => ({
      "resend-signature": crypto.createHmac("sha256", SECRETS.RESEND_INBOUND_SECRET).update(body).digest("hex"),
    })],
    ["a legacy hex value in svix-signature", (body) => ({
      "svix-signature": crypto.createHmac("sha256", SECRETS.RESEND_INBOUND_SECRET).update(body).digest("hex"),
    })],
  ];

  it.each(rejected)("returns 400 and writes nothing for %s", async (_label, headers) => {
    const body = payload();
    const res = await deliver(app, PATH, body, headers(body));

    expect(res.status).toBe(400);
    expect(fakeDb.writes()).toEqual([]);
    expect(queueAdd).not.toHaveBeenCalled();
  });

  it("returns 400 and writes nothing for a signed body that isn't JSON", async () => {
    const res = await send("not json");
    expect(res.status).toBe(400);
    expect(fakeDb.writes()).toEqual([]);
  });

  it("returns 500 and writes nothing when the secret can't be read", async () => {
    vi.mocked(getServiceSecret).mockRejectedValue(new Error("secret not found"));
    const res = await send();

    expect(res.status).toBe(500);
    expect(fakeDb.writes()).toEqual([]);
    expect(queueAdd).not.toHaveBeenCalled();
  });

  it.each([
    ["empty", ""],
    ["unprefixed", "plainsecret"],
    ["not base64", "whsec_!!!!not-base64"],
    ["shorter than 16 bytes", toSecret(Buffer.from("tiny-key"))],
  ])("returns 500, writes nothing and leaks nothing when the secret is %s", async (_label, secret) => {
    vi.mocked(getServiceSecret).mockResolvedValue(secret);
    const body = payload();
    const res = await deliver(app, PATH, body, svixHeaders(body, { key: Buffer.from(secret) }));

    expect(res.status).toBe(500);
    expect(fakeDb.writes()).toEqual([]);
    if (secret) {
      expect(res.text).not.toContain(secret);
      expect(JSON.stringify(errorLog.mock.calls)).not.toContain(secret);
    }
  });
});

describe("retry after a partial failure", () => {
  it.each([
    ["stops on reply", true, 1],
    ["keeps running", false, 0],
  ])(
    "queue add fails, then succeeds: one reply, counted once (sequence %s)",
    async (_label, stopOnReply, expectedCount) => {
      seedSequence(stopOnReply);
      queueAdd.mockRejectedValueOnce(new Error("redis at cache-host-3 is down"));

      const first = await send();

      expect(first.status).toBe(500);
      expect(first.text).not.toContain("cache-host-3");
      expect(processedAt()).toBeUndefined();
      expect(replies()).toHaveLength(1);

      fakeDb.client.coldRecipient.findFirst.mockClear();
      const retry = await send();

      expect(retry.status).toBe(200);
      expect(retry.body).toEqual({ received: true, matched: true, replyId: REPLY_ID });
      // The stored reply short-circuits matching (the recipient may already be REPLIED).
      expect(fakeDb.client.coldRecipient.findFirst).not.toHaveBeenCalled();
      expect(fakeDb.client.coldReply.create).toHaveBeenCalledTimes(1);
      expect(replies()).toHaveLength(1);
      expect(totalReplied()).toBe(expectedCount);
      expect(fakeDb.client.coldSequence.update).toHaveBeenCalledTimes(expectedCount);
      expect(queueAdd).toHaveBeenCalledTimes(2);
      expect(queueAdd.mock.calls[1]).toEqual(queueAdd.mock.calls[0]);
      expect(queueAdd.mock.calls[1][2]).toEqual({ jobId: JOB_ID });
      expect(processedAt()).toBeInstanceOf(Date);
    },
  );

  it("marking the event processed fails: the retry queues the same job and counts nothing twice", async () => {
    seedSequence();
    fakeDb.failOnce("resendWebhookEvent", "update");

    expect((await send()).status).toBe(500);
    expect((await send()).status).toBe(200);

    expect(replies()).toHaveLength(1);
    expect(totalReplied()).toBe(1);
    expect(queueAdd.mock.calls.map((c) => c[2]?.jobId)).toEqual([JOB_ID, JOB_ID]);
    expect(processedAt()).toBeInstanceOf(Date);
  });

  it.each(["coldRecipient", "coldSequence"] as const)(
    "a failed %s write rolls the reply back, so the retry applies everything exactly once",
    async (model) => {
      seedSequence();
      fakeDb.failOnce(model, "update");

      const first = await send();

      expect(first.status).toBe(500);
      expect(replies()).toEqual([]);
      expect(fakeDb.rows("coldRecipient")[0].status).toBe("ACTIVE");
      expect(totalReplied()).toBe(0);
      expect(queueAdd).not.toHaveBeenCalled();
      expect(processedAt()).toBeUndefined();

      const retry = await send();

      expect(retry.status).toBe(200);
      expect(replies()).toHaveLength(1);
      expect(fakeDb.rows("coldRecipient")[0].status).toBe("REPLIED");
      expect(totalReplied()).toBe(1);
      expect(queueAdd).toHaveBeenCalledTimes(1);
    },
  );
});

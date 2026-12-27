/**
 * CAL-027 / CAL-032 — Resend inbound webhook (/api/cold-email/inbound/resend):
 * Svix signature, svix-id idempotency, retry safety after partial failure and
 * org attribution of replies by per-send reply token (D-006). The From address
 * and the receiving mailbox/domain are never an identity.
 *
 * Removed with CAL-032 (behaviour no longer exists): the From-address fallback
 * ("unmatched sender" by address, the REPLIED/BOUNCED/UNSUBSCRIBED fallback
 * test keyed on address) and the In-Reply-To thread preference.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import crypto from "node:crypto";
import express from "express";
import { fakeDb } from "./helpers/fakePrisma.js";
import { deliver, nowSeconds, svixHeaders, toSecret, EMAIL_KEY, INBOUND_KEY } from "./helpers/svix.js";
import { getServiceSecret } from "../config.js";
import { coldReplyQueue } from "../lib/queue.js";
import { signTrackingHash } from "../lib/coldEmailRender.js";
import { replyAddressFor } from "../lib/replyToken.js";
import inboundRouter from "../routes/coldEmailInbound.js";
import { htmlToText } from "../lib/htmlToText.js";

vi.mock("@callora/shared", async () => ({
  ...(await vi.importActual<object>("@callora/shared")),
  prisma: (await import("./helpers/fakePrisma.js")).fakeDb.client,
  isOrgClosed: async () => false,
}));
vi.mock("../config.js", () => ({ getServiceSecret: vi.fn() }));
vi.mock("../lib/queue.js", () => ({ coldReplyQueue: { add: vi.fn() } }));
const mail = vi.hoisted(() => ({ get: vi.fn(), byId: new Map<string, { text?: string; html?: string }>() }));
vi.mock("../lib/resendClient.js", () => ({ getReceivedEmail: mail.get }));
vi.mock("../lib/htmlToText.js", async (original) => {
  const real = await original<typeof import("../lib/htmlToText.js")>();
  return { ...real, htmlToText: vi.fn(real.htmlToText) };
});

const PATH = "/api/cold-email/inbound/resend";
const SECRETS: Record<string, string> = {
  RESEND_WEBHOOK_SECRET: toSecret(EMAIL_KEY),
  RESEND_INBOUND_SECRET: toSecret(INBOUND_KEY),
};
const SVIX_ID = "msg_in_1";
const REPLY_ID = `inbound:${SVIX_ID}`;
const JOB_ID = `classify-inbound-${SVIX_ID}`;
const TRACK_KEY = "inbound-test-track-secret-0123456789";
const REPLY_DOMAIN = "reply.callora-test.example";

// cuid-like ids: token send ids must match [a-z0-9]{20,40}.
const SEND_1 = "cmsend1aaaaaaaaaaaaaaaaaa";
const SEND_A = "cmsendaaaaaaaaaaaaaaaaaaa";
const SEND_B = "cmsendbbbbbbbbbbbbbbbbbbb";
const SEND_A2 = "cmsendaa2aaaaaaaaaaaaaaaa";

const app = express();
app.use("/api/cold-email/inbound", inboundRouter);

/** Token address for a send, minted by the production helper. */
const tokenFor = (sendId: string): string => {
  const addr = replyAddressFor(sendId);
  if (!addr) throw new Error("reply domain not configured in test");
  return addr;
};

/** Real `email.received` shape: metadata only. `text` and `html` are what Resend's API has. */
function payload({ text, html, ...data }: Record<string, unknown> = {}, type = "email.received"): string {
  if (text !== undefined || html !== undefined) {
    data.email_id ??= `inbound-email-with-text-${mail.byId.size}`;
    mail.byId.set(data.email_id as string, { text: text as string, html: html as string });
  }
  return JSON.stringify({
    type,
    created_at: "2026-11-28T10:00:00.000Z",
    data: {
      email_id: "inbound-email-1",
      from: "Jane <Jane@Prospect.test>",
      to: [tokenFor(SEND_1)],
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
  fakeDb.seed("coldSequence", { id: "seq-1", organizationId: "org-1", stopOnReply, totalReplied: 0 });
  fakeDb.seed("coldSend", {
    id: SEND_1,
    recipientId: "rcpt-1",
    sequenceId: "seq-1",
    organizationId: "org-1",
    email: "jane@prospect.test",
  });
}

const P = "p@x.com";

/** p is a recipient of org-a and org-b, each with its own sequence and send. */
function seedTwoOrgs(opts: { aUpdated?: number; bUpdated?: number; stopOnReply?: boolean } = {}) {
  const { aUpdated = 100, bUpdated = 200, stopOnReply = true } = opts;
  fakeDb.seed(
    "coldRecipient",
    recipient({ id: "rcpt-a", organizationId: "org-a", sequenceId: "seq-a", email: P, updatedAt: aUpdated }),
    recipient({ id: "rcpt-b", organizationId: "org-b", sequenceId: "seq-b", email: P, updatedAt: bUpdated }),
  );
  fakeDb.seed(
    "coldSequence",
    { id: "seq-a", organizationId: "org-a", stopOnReply, totalReplied: 0 },
    { id: "seq-b", organizationId: "org-b", stopOnReply, totalReplied: 0 },
  );
  fakeDb.seed(
    "coldSend",
    { id: SEND_A, recipientId: "rcpt-a", sequenceId: "seq-a", organizationId: "org-a", email: P, providerMessageId: "prov-a" },
    { id: SEND_B, recipientId: "rcpt-b", sequenceId: "seq-b", organizationId: "org-b", email: P, providerMessageId: "prov-b" },
  );
}

const replies = () => fakeDb.rows("coldReply");
const row = (model: "coldRecipient" | "coldSequence", id: string) => fakeDb.rows(model).find((r) => r.id === id)!;
const totalReplied = () => fakeDb.rows("coldSequence")[0].totalReplied;
const processedAt = (id = REPLY_ID) => fakeDb.rows("resendWebhookEvent").find((e) => e.id === id)?.processedAt;
const queueAdd = vi.mocked(coldReplyQueue.add);

let errorLog: ReturnType<typeof vi.spyOn>;
let warnLog: ReturnType<typeof vi.spyOn>;
let infoLog: ReturnType<typeof vi.spyOn>;
let plainLog: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  vi.clearAllMocks();
  fakeDb.reset();
  queueAdd.mockReset();
  mail.byId.clear();
  mail.get.mockReset().mockImplementation(async (id: string) => {
    const { text = "", html = "" } = mail.byId.get(id) ?? {};
    return { text, html };
  });
  vi.stubEnv("COLD_EMAIL_TRACK_SECRET", TRACK_KEY);
  vi.stubEnv("COLD_EMAIL_REPLY_DOMAIN", REPLY_DOMAIN);
  vi.mocked(getServiceSecret).mockImplementation(async (name) => SECRETS[name]);
  errorLog = vi.spyOn(console, "error").mockImplementation(() => undefined);
  warnLog = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  infoLog = vi.spyOn(console, "info").mockImplementation(() => undefined);
  plainLog = vi.spyOn(console, "log").mockImplementation(() => undefined);
});
afterEach(() => {
  vi.unstubAllEnvs();
  errorLog.mockRestore();
  warnLog.mockRestore();
  infoLog.mockRestore();
  plainLog.mockRestore();
});

/** Nothing was stored, paused, counted or queued, and only the event row was written. */
function expectNothingChanged() {
  expect(replies()).toEqual([]);
  expect(queueAdd).not.toHaveBeenCalled();
  expect(fakeDb.writes()).toEqual(["resendWebhookEvent.update", "resendWebhookEvent.upsert"]);
}

/**
 * AC 3 + 11: 200 matched:false, event processed, one log line carrying only the
 * svix-id and the reason, nothing identifying in any console call.
 */
async function expectUnmatched(
  res: { status: number; body: Record<string, unknown> | null },
  reason: string,
  leaks: string[] = [],
) {
  expect(res.status).toBe(200);
  expect(res.body).toEqual({ received: true, matched: false });
  expect(processedAt()).toBeInstanceOf(Date);
  expectNothingChanged();

  expect(warnLog).toHaveBeenCalledTimes(1);
  expect(warnLog.mock.calls[0]).toEqual([`[cold-email-inbound] unmatched svix-id=${SVIX_ID} reason=${reason}`]);
  const everything = JSON.stringify([
    warnLog.mock.calls,
    errorLog.mock.calls,
    infoLog.mock.calls,
    plainLog.mock.calls,
  ]).toLowerCase();
  for (const secret of ["jane@prospect.test", "p@x.com", "re: hello", "prospect.test", "@x.com", REPLY_DOMAIN, ...leaks]) {
    expect(everything).not.toContain(secret.toLowerCase());
  }
  expect(errorLog).not.toHaveBeenCalled();
}

describe("a valid email.received delivery", () => {
  it("stores one reply under the send's org and queues classification", async () => {
    seedSequence();
    const res = await send();

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ received: true, matched: true, replyId: REPLY_ID });
    expect(fakeDb.tx.coldReply.create).toHaveBeenCalledTimes(1);
    expect(replies()).toEqual([
      expect.objectContaining({
        id: REPLY_ID,
        fromEmail: "jane@prospect.test",
        organizationId: "org-1",
        sequenceId: "seq-1",
        recipientId: "rcpt-1",
        sendId: SEND_1,
        subject: "Re: hello",
        bodyText: "",
      }),
    ]);
    expect(queueAdd).toHaveBeenCalledTimes(1);
    expect(queueAdd).toHaveBeenCalledWith("classify", { replyId: REPLY_ID, late: false, paused: true }, { jobId: JOB_ID });
    expect(processedAt()).toBeInstanceOf(Date);
    expect(getServiceSecret).toHaveBeenCalledWith("RESEND_INBOUND_SECRET");
    expect(warnLog).not.toHaveBeenCalled();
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

  it("stores a subject and text without what the database refuses", async () => {
    seedSequence();
    await send(payload({ subject: "unsub\u0000scribe \ud83d", text: "a\u0000b" }));
    expect(replies()[0]).toMatchObject({ subject: "unsubscribe ", bodyText: "ab" });
  });

  it("also accepts a PENDING recipient", async () => {
    fakeDb.seed("coldRecipient", recipient({ status: "PENDING" }));
    fakeDb.seed("coldSequence", { id: "seq-1", organizationId: "org-1", stopOnReply: true, totalReplied: 0 });
    fakeDb.seed("coldSend", { id: SEND_1, recipientId: "rcpt-1", sequenceId: "seq-1", organizationId: "org-1" });

    const res = await send();
    expect(res.body).toMatchObject({ matched: true });
    expect(fakeDb.rows("coldRecipient")[0].status).toBe("REPLIED");
  });

  it("never puts ':' in the BullMQ job id, even if the svix-id has one", async () => {
    seedSequence();
    await send(payload(), "msg:with:colons");

    const jobId = queueAdd.mock.calls[0][2]?.jobId;
    expect(jobId).toBe("classify-inbound-msg-with-colons");
    expect(jobId).not.toContain(":");
  });

  it("takes the From address in the final angle brackets, and it plays no part in attribution", async () => {
    seedSequence();
    fakeDb.seed("coldRecipient", recipient({ id: "rcpt-victim", organizationId: "org-2", email: "victim@other.test" }));

    await send(payload({ from: '"<victim@other.test>" <Jane@Prospect.test>' }));

    expect(replies()).toEqual([expect.objectContaining({ fromEmail: "jane@prospect.test", organizationId: "org-1" })]);
    expect(row("coldRecipient", "rcpt-victim").status).toBe("ACTIVE");
  });

  it("accepts a bare from address", async () => {
    seedSequence();
    await send(payload({ from: "JANE@prospect.test" }));
    expect(replies()[0].fromEmail).toBe("jane@prospect.test");
  });

  it("attributes a reply written from a different address than the recipient's (token is the proof, D-006)", async () => {
    seedSequence();
    await send(payload({ from: "assistant@prospect.test" }));
    expect(replies()).toEqual([expect.objectContaining({ recipientId: "rcpt-1", fromEmail: "assistant@prospect.test" })]);
  });

  it("returns 400 for a delivery with no from address", async () => {
    seedSequence();
    const res = await send(payload({ from: "" }));
    expect(res.status).toBe(400);
    expect(replies()).toEqual([]);
    expect(queueAdd).not.toHaveBeenCalled();
  });

  it.each([
    ["to (array)", () => ({ to: [tokenFor(SEND_1)] })],
    ["to (string)", () => ({ to: tokenFor(SEND_1) })],
    ["cc", () => ({ to: ["someone@else.test"], cc: [tokenFor(SEND_1)] })],
    ["received_for", () => ({ to: ["someone@else.test"], received_for: [tokenFor(SEND_1)] })],
    ["an upper-cased address", () => ({ to: [tokenFor(SEND_1).toUpperCase()] })],
    ["a display-name address", () => ({ to: [`Callora <${tokenFor(SEND_1)}>`] })],
    ["a token on a different domain", () => ({ to: [tokenFor(SEND_1).replace(REPLY_DOMAIN, "other.example")] })],
    ["the same token in to and received_for", () => ({ to: [tokenFor(SEND_1)], received_for: [tokenFor(SEND_1)] })],
    ["a valid token next to an unrelated address", () => ({ to: ["a@else.test", tokenFor(SEND_1), "b@else.test"] })],
  ])("finds the token in %s", async (_label, data) => {
    seedSequence();
    const res = await send(payload(data()));
    expect(res.body).toEqual({ received: true, matched: true, replyId: REPLY_ID });
    expect(replies()).toHaveLength(1);
  });
});

describe("tenant isolation", () => {
  it("takes the org from the send row and ignores any org, sequence or recipient named in the payload (AC 6)", async () => {
    seedSequence();
    fakeDb.seed("coldRecipient", recipient({ id: "rcpt-2", organizationId: "org-2", sequenceId: "seq-2" }));
    fakeDb.seed("coldSequence", { id: "seq-2", organizationId: "org-2", stopOnReply: true, totalReplied: 0 });
    const inner = { organizationId: "org-2", org: "org-2", sequenceId: "seq-2", recipientId: "rcpt-2" };
    const body = JSON.stringify({
      ...(JSON.parse(payload(inner)) as object),
      ...inner,
    });

    await send(body);

    expect(replies()).toEqual([
      expect.objectContaining({ organizationId: "org-1", sequenceId: "seq-1", recipientId: "rcpt-1" }),
    ]);
    expect(row("coldRecipient", "rcpt-2").status).toBe("ACTIVE");
    expect(row("coldSequence", "seq-2").totalReplied).toBe(0);
  });

  describe("shared prospect: p@x.com is ACTIVE in org-a and org-b (AC 1, 2)", () => {
    it.each([
      ["org-b's row is newer", 100, 200],
      ["org-a's row is newer", 200, 100],
      ["equal updatedAt", 100, 100],
    ])("a reply to org-a's send lands on org-a only when %s", async (_label, aUpdated, bUpdated) => {
      seedTwoOrgs({ aUpdated, bUpdated });
      const before = { b: { ...row("coldRecipient", "rcpt-b") }, seqB: { ...row("coldSequence", "seq-b") } };

      const res = await send(payload({ from: P, to: [tokenFor(SEND_A)] }));

      expect(res.body).toEqual({ received: true, matched: true, replyId: REPLY_ID });
      expect(replies()).toEqual([
        expect.objectContaining({ organizationId: "org-a", sequenceId: "seq-a", recipientId: "rcpt-a", sendId: SEND_A }),
      ]);
      expect(row("coldRecipient", "rcpt-a")).toMatchObject({ status: "REPLIED", nextSendAt: null });
      expect(row("coldSequence", "seq-a").totalReplied).toBe(1);
      // Nothing of org-b's changed.
      expect(row("coldRecipient", "rcpt-b")).toEqual(before.b);
      expect(row("coldSequence", "seq-b")).toEqual(before.seqB);
      expect(row("coldSequence", "seq-b").totalReplied).toBe(0);
    });

    it("a reply to org-b's send lands on org-b only, even though org-a is the newer row", async () => {
      seedTwoOrgs({ aUpdated: 300, bUpdated: 100 });
      await send(payload({ from: P, to: [tokenFor(SEND_B)] }));

      expect(replies()).toEqual([expect.objectContaining({ organizationId: "org-b", recipientId: "rcpt-b", sendId: SEND_B })]);
      expect(row("coldRecipient", "rcpt-a").status).toBe("ACTIVE");
      expect(row("coldSequence", "seq-a").totalReplied).toBe(0);
    });

    // The original pinned bug (CAL-027 follow-up F3), now fixed by CAL-032.
    it("attaches a reply to the org whose send the reply token names, not the more recently updated one", async () => {
      seedTwoOrgs({ aUpdated: 100, bUpdated: 200 });

      await send(payload({ from: P, to: [tokenFor(SEND_A)] }));

      expect(replies()).toHaveLength(1);
      expect(replies()[0].organizationId).toBe("org-a");
    });
  });

  describe("same prospect in two sequences of one org (AC 2)", () => {
    function seedSameOrg() {
      fakeDb.seed(
        "coldRecipient",
        recipient({ id: "rcpt-a", organizationId: "org-a", sequenceId: "seq-a", email: P, updatedAt: 100 }),
        recipient({ id: "rcpt-a2", organizationId: "org-a", sequenceId: "seq-a2", email: P, updatedAt: 500 }),
      );
      fakeDb.seed(
        "coldSequence",
        { id: "seq-a", organizationId: "org-a", stopOnReply: true, totalReplied: 0 },
        { id: "seq-a2", organizationId: "org-a", stopOnReply: true, totalReplied: 0 },
      );
      fakeDb.seed(
        "coldSend",
        { id: SEND_A, recipientId: "rcpt-a", sequenceId: "seq-a", organizationId: "org-a", email: P },
        { id: SEND_A2, recipientId: "rcpt-a2", sequenceId: "seq-a2", organizationId: "org-a", email: P },
      );
    }

    it("goes to the sequence the send belongs to, not the more recently updated one", async () => {
      seedSameOrg();
      await send(payload({ from: P, to: [tokenFor(SEND_A)] }));

      expect(replies()).toEqual([expect.objectContaining({ sequenceId: "seq-a", recipientId: "rcpt-a", sendId: SEND_A })]);
      expect(row("coldRecipient", "rcpt-a").status).toBe("REPLIED");
      expect(row("coldSequence", "seq-a").totalReplied).toBe(1);
      expect(row("coldRecipient", "rcpt-a2").status).toBe("ACTIVE");
      expect(row("coldSequence", "seq-a2").totalReplied).toBe(0);
    });

    it("and the other way round", async () => {
      seedSameOrg();
      await send(payload({ from: P, to: [tokenFor(SEND_A2)] }));

      expect(replies()).toEqual([expect.objectContaining({ sequenceId: "seq-a2", recipientId: "rcpt-a2" })]);
      expect(row("coldRecipient", "rcpt-a").status).toBe("ACTIVE");
      expect(row("coldSequence", "seq-a").totalReplied).toBe(0);
    });
  });

  describe("forged From (AC 4)", () => {
    function seedAttackerMailboxes() {
      fakeDb.seed("coldEmailDomain", { id: "dom-a", organizationId: "org-a", domain: "acme.test" }, { id: "dom-pool", organizationId: null, domain: "pool.test" });
      fakeDb.seed(
        "coldEmailSender",
        { id: "sender-a", organizationId: "org-a", domainId: "dom-a", email: "replies@acme.test", fromEmail: "replies@acme.test" },
        { id: "sender-pool", organizationId: null, domainId: "dom-pool", email: "sales@pool.test", fromEmail: "sales@pool.test" },
      );
    }
    const trackingHashToken = () => `r-${SEND_A}-${signTrackingHash(SEND_A)}00000000@${REPLY_DOMAIN}`;
    const addressMacToken = () =>
      `r-${SEND_A}-${crypto.createHmac("sha256", TRACK_KEY).update(P).digest("hex").slice(0, 24)}@${REPLY_DOMAIN}`;
    const sendIdMacToken = () =>
      `r-${SEND_A}-${crypto.createHmac("sha256", TRACK_KEY).update(SEND_A).digest("hex").slice(0, 24)}@${REPLY_DOMAIN}`;

    it("a forged From with only public mailboxes pauses nothing in either org", async () => {
      seedTwoOrgs();
      seedAttackerMailboxes();

      const res = await send(payload({ from: P, to: ["replies@acme.test", "sales@pool.test"] }));

      await expectUnmatched(res, "no_token", ["acme.test", "pool.test"]);
      expect(row("coldRecipient", "rcpt-a").status).toBe("ACTIVE");
      expect(row("coldRecipient", "rcpt-b").status).toBe("ACTIVE");
      expect(row("coldSequence", "seq-a").totalReplied).toBe(0);
      expect(row("coldSequence", "seq-b").totalReplied).toBe(0);
    });

    it.each([
      ["the public tracking hash", trackingHashToken],
      ["an HMAC of the prospect's address", addressMacToken],
      ["an HMAC of the bare send id", sendIdMacToken],
      ["a guessed mac", () => `r-${SEND_A}-${"0".repeat(24)}@${REPLY_DOMAIN}`],
      ["a mac from another send", () => `r-${SEND_A}-${crypto.createHmac("sha256", TRACK_KEY).update(`cold-reply:v1:${SEND_B}`).digest("hex").slice(0, 24)}@${REPLY_DOMAIN}`],
    ])("a token built from %s is rejected as invalid_token and pauses nothing", async (_label, make) => {
      seedTwoOrgs();
      seedAttackerMailboxes();

      const res = await send(payload({ from: P, to: ["replies@acme.test", "sales@pool.test", make()] }));

      await expectUnmatched(res, "invalid_token", [SEND_A, SEND_B]);
      expect(row("coldRecipient", "rcpt-a").status).toBe("ACTIVE");
      expect(row("coldRecipient", "rcpt-b").status).toBe("ACTIVE");
      expect(row("coldSequence", "seq-a").totalReplied).toBe(0);
      expect(row("coldSequence", "seq-b").totalReplied).toBe(0);
    });

    it("a token signed with a different key (e.g. after rotation) is invalid_token", async () => {
      seedTwoOrgs();
      const old = tokenFor(SEND_A);
      vi.stubEnv("COLD_EMAIL_TRACK_SECRET", "rotated-secret-0123456789");

      await expectUnmatched(await send(payload({ from: P, to: [old] })), "invalid_token", [SEND_A]);
      expect(row("coldRecipient", "rcpt-a").status).toBe("ACTIVE");
    });

    it("with the track secret missing, nothing verifies and the reply is unmatched, not a 500", async () => {
      seedTwoOrgs();
      const body = payload({ from: P, to: [tokenFor(SEND_A)] });
      vi.stubEnv("COLD_EMAIL_TRACK_SECRET", "");
      vi.stubEnv("NEXTAUTH_SECRET", "");

      const res = await send(body);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ received: true, matched: false });
      expect(replies()).toEqual([]);
      expect(row("coldRecipient", "rcpt-a").status).toBe("ACTIVE");
    });
  });

  it("a pool-domain mailbox never attributes a reply (AC 5)", async () => {
    seedSequence();
    fakeDb.seed("coldEmailDomain", { id: "dom-pool", organizationId: null, domain: "pool.test" });
    fakeDb.seed("coldEmailSender", { id: "sender-pool", organizationId: null, domainId: "dom-pool", email: "sales@pool.test", fromEmail: "sales@pool.test" });

    const res = await send(payload({ to: ["sales@pool.test"], received_for: ["sales@pool.test"] }));

    await expectUnmatched(res, "no_token", ["pool.test"]);
    expect(fakeDb.rows("coldRecipient")[0].status).toBe("ACTIVE");
  });

  it("a tenant-owned sender mailbox never attributes a reply by itself", async () => {
    seedSequence();
    fakeDb.seed("coldEmailDomain", { id: "dom-1", organizationId: "org-1", domain: "acme.test" });
    fakeDb.seed("coldEmailSender", { id: "sender-1", organizationId: "org-1", domainId: "dom-1", email: "replies@acme.test", fromEmail: "replies@acme.test" });

    await expectUnmatched(await send(payload({ to: ["replies@acme.test"] })), "no_token", ["acme.test"]);
    expect(fakeDb.rows("coldRecipient")[0].status).toBe("ACTIVE");
  });

  it("org-b's sender mailbox while p is only in org-a's sequence: unmatched, nothing written for either org (AC 6)", async () => {
    fakeDb.seed("coldRecipient", recipient({ id: "rcpt-a", organizationId: "org-a", sequenceId: "seq-a", email: P }));
    fakeDb.seed("coldSequence", { id: "seq-a", organizationId: "org-a", stopOnReply: true, totalReplied: 0 }, { id: "seq-b", organizationId: "org-b", stopOnReply: true, totalReplied: 0 });
    fakeDb.seed("coldSend", { id: SEND_A, recipientId: "rcpt-a", sequenceId: "seq-a", organizationId: "org-a", email: P });
    fakeDb.seed("coldEmailDomain", { id: "dom-b", organizationId: "org-b", domain: "beta.test" });
    fakeDb.seed("coldEmailSender", { id: "sender-b", organizationId: "org-b", domainId: "dom-b", email: "hello@beta.test", fromEmail: "hello@beta.test" });

    const res = await send(payload({ from: P, to: ["hello@beta.test"] }));

    await expectUnmatched(res, "no_token", ["beta.test"]);
    expect(row("coldRecipient", "rcpt-a").status).toBe("ACTIVE");
    expect(row("coldSequence", "seq-a").totalReplied).toBe(0);
    expect(row("coldSequence", "seq-b").totalReplied).toBe(0);
  });

  it("In-Reply-To naming org-b's send plus a valid token for org-a's send lands on org-a only (AC 6)", async () => {
    seedTwoOrgs();

    await send(payload({ from: P, to: [tokenFor(SEND_A)], headers: { "in-reply-to": "<prov-b@resend.dev>", references: "<prov-b@resend.dev>" } }));

    expect(replies()).toEqual([expect.objectContaining({ organizationId: "org-a", recipientId: "rcpt-a", sendId: SEND_A })]);
    expect(row("coldRecipient", "rcpt-b").status).toBe("ACTIVE");
    expect(row("coldSequence", "seq-b").totalReplied).toBe(0);
  });

  it("In-Reply-To alone, naming a real send, attributes nothing", async () => {
    seedTwoOrgs();

    const res = await send(payload({ from: P, to: ["replies@acme.test"], headers: { "in-reply-to": "<prov-b@resend.dev>" } }));

    await expectUnmatched(res, "no_token", ["prov-b", "acme.test"]);
    expect(row("coldRecipient", "rcpt-b").status).toBe("ACTIVE");
    expect(row("coldRecipient", "rcpt-a").status).toBe("ACTIVE");
  });
});

describe("unmatched replies (AC 3, 11)", () => {
  const sendBToken = () => tokenFor(SEND_B);

  it("no token at all: no_token", async () => {
    seedTwoOrgs();
    await expectUnmatched(await send(payload({ from: P, to: ["replies@acme.test"] })), "no_token", ["acme.test"]);
  });

  it("no recipient addresses at all: no_token", async () => {
    seedTwoOrgs();
    await expectUnmatched(await send(payload({ from: P, to: [] })), "no_token");
  });

  it("an invalid mac: invalid_token", async () => {
    seedTwoOrgs();
    const bad = `r-${SEND_A}-${"a".repeat(24)}@${REPLY_DOMAIN}`;
    await expectUnmatched(await send(payload({ from: P, to: [bad] })), "invalid_token", [SEND_A, "a".repeat(24)]);
  });

  it("a valid-mac token for a send that does not exist: send_not_found", async () => {
    seedTwoOrgs();
    const ghost = tokenFor("cmghostghostghostghostgho");
    await expectUnmatched(await send(payload({ from: P, to: [ghost] })), "send_not_found", ["cmghost"]);
  });

  it("valid tokens for two orgs' sends in to + cc: multiple_tokens, nothing changes for either org", async () => {
    seedTwoOrgs();

    const res = await send(payload({ from: P, to: [tokenFor(SEND_A)], cc: [sendBToken()] }));

    await expectUnmatched(res, "multiple_tokens", [SEND_A, SEND_B]);
    expect(row("coldRecipient", "rcpt-a").status).toBe("ACTIVE");
    expect(row("coldRecipient", "rcpt-b").status).toBe("ACTIVE");
    expect(row("coldSequence", "seq-a").totalReplied).toBe(0);
    expect(row("coldSequence", "seq-b").totalReplied).toBe(0);
  });

  it("two sends of the same org in the same message: multiple_tokens", async () => {
    seedTwoOrgs();
    fakeDb.seed("coldSend", { id: SEND_A2, recipientId: "rcpt-a", sequenceId: "seq-a", organizationId: "org-a", email: P });
    await expectUnmatched(
      await send(payload({ from: P, to: [tokenFor(SEND_A), tokenFor(SEND_A2)] })),
      "multiple_tokens",
      [SEND_A, SEND_A2],
    );
  });

  it("one valid token next to an invalid one still attributes to the valid send", async () => {
    seedTwoOrgs();
    const bad = `r-${SEND_B}-${"b".repeat(24)}@${REPLY_DOMAIN}`;

    await send(payload({ from: P, to: [tokenFor(SEND_A), bad] }));

    expect(replies()).toEqual([expect.objectContaining({ organizationId: "org-a", sendId: SEND_A })]);
    expect(row("coldRecipient", "rcpt-b").status).toBe("ACTIVE");
  });

  it("the send's org differs from its recipient's org: recipient_mismatch", async () => {
    // send-a claims org-a but points at org-b's recipient.
    fakeDb.seed("coldRecipient", recipient({ id: "rcpt-b", organizationId: "org-b", sequenceId: "seq-b", email: P }));
    fakeDb.seed("coldSequence", { id: "seq-b", organizationId: "org-b", stopOnReply: true, totalReplied: 0 });
    fakeDb.seed("coldSend", { id: SEND_A, recipientId: "rcpt-b", sequenceId: "seq-b", organizationId: "org-a", email: P });

    await expectUnmatched(await send(payload({ from: P, to: [tokenFor(SEND_A)] })), "recipient_mismatch", [SEND_A]);
    expect(row("coldRecipient", "rcpt-b").status).toBe("ACTIVE");
    expect(row("coldSequence", "seq-b").totalReplied).toBe(0);
  });

  it("the send's sequence differs from its recipient's sequence: recipient_mismatch", async () => {
    fakeDb.seed("coldRecipient", recipient({ id: "rcpt-a", organizationId: "org-a", sequenceId: "seq-a", email: P }));
    fakeDb.seed("coldSequence", { id: "seq-a", organizationId: "org-a", stopOnReply: true, totalReplied: 0 }, { id: "seq-x", organizationId: "org-a", stopOnReply: true, totalReplied: 0 });
    fakeDb.seed("coldSend", { id: SEND_A, recipientId: "rcpt-a", sequenceId: "seq-x", organizationId: "org-a", email: P });

    await expectUnmatched(await send(payload({ from: P, to: [tokenFor(SEND_A)] })), "recipient_mismatch", [SEND_A]);
    expect(row("coldRecipient", "rcpt-a").status).toBe("ACTIVE");
  });

  it("the send's recipient row is gone: recipient_mismatch", async () => {
    fakeDb.seed("coldSequence", { id: "seq-a", organizationId: "org-a", stopOnReply: true, totalReplied: 0 });
    fakeDb.seed("coldSend", { id: SEND_A, recipientId: "rcpt-gone", sequenceId: "seq-a", organizationId: "org-a", email: P });

    await expectUnmatched(await send(payload({ from: P, to: [tokenFor(SEND_A)] })), "recipient_mismatch", [SEND_A]);
  });

  it("the sequence's org differs from the recipient's org: recipient_mismatch, nothing paused", async () => {
    fakeDb.seed("coldRecipient", recipient({ id: "rcpt-a", organizationId: "org-a", sequenceId: "seq-a", email: P }));
    fakeDb.seed("coldSequence", { id: "seq-a", organizationId: "org-b", stopOnReply: true, totalReplied: 0 });
    fakeDb.seed("coldSend", { id: SEND_A, recipientId: "rcpt-a", sequenceId: "seq-a", organizationId: "org-a", email: P });

    await expectUnmatched(await send(payload({ from: P, to: [tokenFor(SEND_A)] })), "recipient_mismatch", [SEND_A]);
    expect(row("coldRecipient", "rcpt-a").status).toBe("ACTIVE");
    expect(row("coldSequence", "seq-a").totalReplied).toBe(0);
  });

  it("the sequence row is gone: recipient_mismatch", async () => {
    fakeDb.seed("coldRecipient", recipient({ id: "rcpt-a", organizationId: "org-a", sequenceId: "seq-a", email: P }));
    fakeDb.seed("coldSend", { id: SEND_A, recipientId: "rcpt-a", sequenceId: "seq-a", organizationId: "org-a", email: P });

    await expectUnmatched(await send(payload({ from: P, to: [tokenFor(SEND_A)] })), "recipient_mismatch", [SEND_A]);
    expect(row("coldRecipient", "rcpt-a").status).toBe("ACTIVE");
  });

  it.each(["REPLIED", "BOUNCED", "UNSUBSCRIBED", "COMPLETED"])(
    "a valid token whose recipient is %s: kept and read, as it may be an opt-out (CAL-181); status and count untouched",
    async (status) => {
      fakeDb.seed("coldRecipient", recipient({ status }));
      fakeDb.seed("coldSequence", { id: "seq-1", organizationId: "org-1", stopOnReply: true, totalReplied: 0 });
      fakeDb.seed("coldSend", { id: SEND_1, recipientId: "rcpt-1", sequenceId: "seq-1", organizationId: "org-1" });

      expect((await send()).body).toEqual({ received: true, matched: true, replyId: REPLY_ID });
      expect(replies()).toHaveLength(1);
      expect(queueAdd).toHaveBeenCalledWith("classify", { replyId: REPLY_ID, late: true, paused: false }, { jobId: JOB_ID });
      expect(fakeDb.rows("coldRecipient")[0].status).toBe(status);
      expect(totalReplied()).toBe(0);
    },
  );

  it("an unmatched event is idempotent: a retry gets 200 idempotent:true and logs nothing more (AC 8)", async () => {
    seedTwoOrgs();
    const body = payload({ from: P, to: ["replies@acme.test"] });
    await send(body);
    warnLog.mockClear();
    fakeDb.client.coldSend.findUnique.mockClear();

    const retry = await send(body);

    expect(retry.status).toBe(200);
    expect(retry.body).toEqual({ received: true, idempotent: true });
    expect(warnLog).not.toHaveBeenCalled();
    expect(fakeDb.client.coldSend.findUnique).not.toHaveBeenCalled();
    expect(replies()).toEqual([]);
  });

  it("an unmatched event whose mark-processed fails returns 500 and is retried to the same outcome", async () => {
    seedTwoOrgs();
    const body = payload({ from: P, to: ["replies@acme.test"] });
    fakeDb.failOnce("resendWebhookEvent", "update");

    expect((await send(body)).status).toBe(500);
    const retry = await send(body);

    expect(retry.body).toEqual({ received: true, matched: false });
    expect(replies()).toEqual([]);
    expect(queueAdd).not.toHaveBeenCalled();
    expect(processedAt()).toBeInstanceOf(Date);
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
    expect(fakeDb.tx.coldReply.create).toHaveBeenCalledTimes(1);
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
    await send(payload({ message_id: "<def@mail.prospect.test>" }), "msg_in_2");
    expect(replies().map((r) => r.id)).toEqual(["inbound:msg_in_1", "inbound:msg_in_2"]);
  });
});

describe("several events for one email (CAL-041)", () => {
  const DUPLICATE = { received: true, matched: true, duplicate: true };

  it("one after the other: one reply, one job, both closed", async () => {
    seedSequence();
    await send(payload(), "msg_in_1");
    const second = await send(payload(), "msg_in_2");

    expect(second.status).toBe(200);
    expect(second.body).toEqual(DUPLICATE);
    expect(replies()).toHaveLength(1);
    expect(totalReplied()).toBe(1);
    expect(queueAdd).toHaveBeenCalledTimes(1);
    expect(processedAt("inbound:msg_in_2")).toBeInstanceOf(Date);
  });

  it("at the same time: one reply, one job", async () => {
    seedSequence();
    const answers = await Promise.all(["msg_in_1", "msg_in_2", "msg_in_3"].map((id) => send(payload(), id)));

    expect(answers.map((a) => a.status)).toEqual([200, 200, 200]);
    expect(answers.filter((a) => a.body?.duplicate)).toHaveLength(2);
    expect(replies()).toHaveLength(1);
    expect(totalReplied()).toBe(1);
    expect(queueAdd).toHaveBeenCalledTimes(1);
  });

  it("the storing event fails to queue: its own retry does, whatever the other one did", async () => {
    seedSequence();
    queueAdd.mockRejectedValueOnce(new Error("redis down"));
    expect((await send(payload(), "msg_in_1")).status).toBe(500);
    expect((await send(payload(), "msg_in_2")).body).toEqual(DUPLICATE);
    expect((await send(payload(), "msg_in_1")).status).toBe(200);
    expect(queueAdd).toHaveBeenCalledTimes(2);
    expect(replies()).toHaveLength(1);
  });

  it("a failed store gives the claim back", async () => {
    seedSequence();
    fakeDb.failOnce("coldReply", "create");
    expect((await send(payload(), "msg_in_1")).status).toBe(500);
    expect((await send(payload(), "msg_in_2")).body).toMatchObject({ replyId: "inbound:msg_in_2" });
    expect(replies()).toHaveLength(1);
  });

  it.each([
    ["another subject", { subject: "remove me" }],
    ["another text", { text: "remove me" }],
    ["another From address", { from: "other@prospect.test" }],
    ["another Message-ID", { message_id: "<def@mail.prospect.test>" }],
  ])("%s is another reply", async (_label, change) => {
    seedSequence(false);
    await send(payload(), "msg_in_1");
    await send(payload(change), "msg_in_2");
    expect(replies()).toHaveLength(2);
    expect(queueAdd).toHaveBeenCalledTimes(2);
  });

  it.each([undefined, "", "  ", 7])("a Message-ID of %j is never taken for the same email", async (message_id) => {
    seedSequence(false);
    await send(payload({ message_id }), "msg_in_1");
    await send(payload({ message_id }), "msg_in_2");
    expect(replies()).toHaveLength(2);
  });

  it("the same Message-ID in answer to another organisation's email is another reply", async () => {
    seedTwoOrgs();
    await send(payload({ to: [tokenFor(SEND_A)] }), "msg_in_1");
    await send(payload({ to: [tokenFor(SEND_B)] }), "msg_in_2");
    expect(replies().map((r) => r.organizationId)).toEqual(["org-a", "org-b"]);
  });

  it("two different replies at the same time pause and count the person once", async () => {
    seedSequence();
    // Both have read the person as active before either one stores anything.
    let waiting = 0;
    let go!: () => void;
    const both = new Promise<void>((resolve) => (go = resolve));
    const readSequence = async () => {
      if (++waiting === 2) go();
      await both;
      return { stopOnReply: true, organizationId: "org-1" };
    };
    fakeDb.client.coldSequence.findUnique.mockImplementationOnce(readSequence).mockImplementationOnce(readSequence);
    await Promise.all([
      send(payload(), "msg_in_1"),
      send(payload({ message_id: "<def@mail.prospect.test>" }), "msg_in_2"),
    ]);
    expect(replies()).toHaveLength(2);
    expect(totalReplied()).toBe(1);
    const jobs = queueAdd.mock.calls.map((c) => c[1] as { paused?: boolean; late?: boolean });
    expect(jobs.map((j) => [j.paused, j.late]).sort()).toEqual([[false, false], [true, false]]);
  });

  it("a person resumed since we looked is paused again", async () => {
    seedSequence();
    row("coldRecipient", "rcpt-1").status = "REPLIED";
    fakeDb.client.coldSequence.findUnique.mockImplementationOnce(async () => {
      row("coldRecipient", "rcpt-1").status = "ACTIVE";
      return { stopOnReply: true, organizationId: "org-1" };
    });
    await send();
    expect(row("coldRecipient", "rcpt-1")).toMatchObject({ status: "REPLIED", nextSendAt: null });
    expect(queueAdd.mock.calls[0][1]).toMatchObject({ late: false, paused: true });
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
    expect(fakeDb.client.coldSend.findUnique).not.toHaveBeenCalled();
    expect(warnLog).not.toHaveBeenCalled();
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

      fakeDb.client.coldSend.findUnique.mockClear();
      fakeDb.client.coldRecipient.findUnique.mockClear();
      const retry = await send();

      expect(retry.status).toBe(200);
      expect(retry.body).toEqual({ received: true, matched: true, replyId: REPLY_ID });
      // The stored reply short-circuits attribution (the recipient may already be REPLIED).
      expect(fakeDb.client.coldSend.findUnique).not.toHaveBeenCalled();
      expect(fakeDb.client.coldRecipient.findUnique).not.toHaveBeenCalled();
      expect(fakeDb.tx.coldReply.create).toHaveBeenCalledTimes(1);
      expect(replies()).toHaveLength(1);
      expect(totalReplied()).toBe(expectedCount);
      expect(fakeDb.tx.coldSequence.update).toHaveBeenCalledTimes(expectedCount);
      expect(queueAdd).toHaveBeenCalledTimes(2);
      // Whether it was late can no longer be told.
      expect(queueAdd.mock.calls[1].slice(0, 2)).toEqual(["classify", { replyId: REPLY_ID }]);
      expect(queueAdd.mock.calls[1][2]).toEqual({ jobId: JOB_ID });
      expect(processedAt()).toBeInstanceOf(Date);
    },
  );

  it("the retry still completes when the token no longer verifies (stored reply wins over re-attribution)", async () => {
    seedSequence();
    queueAdd.mockRejectedValueOnce(new Error("redis down"));
    const body = payload();
    expect((await send(body)).status).toBe(500);

    vi.stubEnv("COLD_EMAIL_TRACK_SECRET", "rotated-between-attempts-0123");
    const retry = await send(body);

    expect(retry.body).toEqual({ received: true, matched: true, replyId: REPLY_ID });
    expect(replies()).toHaveLength(1);
    expect(totalReplied()).toBe(1);
    expect(processedAt()).toBeInstanceOf(Date);
  });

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

  it.each([
    ["coldRecipient", "updateMany"],
    ["coldSequence", "update"],
  ] as const)(
    "a failed %s write rolls the reply back, so the retry applies everything exactly once",
    async (model, method) => {
      seedSequence();
      fakeDb.failOnce(model, method);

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

describe("an HTML-only reply", () => {
  it("keeps blocks on their own lines, so that opt-out words stay words (CAL-174)", async () => {
    seedSequence();

    await send(payload({ html: "<div>Hi</div><div>remove me</div><div>Jane</div>" }));

    expect(String(replies()[0].bodyText).split("\n").filter(Boolean)).toEqual(["Hi", "remove me", "Jane"]);
  });
});

describe("HTML of a mail that isn't attributed", () => {
  it.each([
    ["no token", { to: ["replies@reply.callora-test.example"] }],
    ["a send that doesn't exist", { to: [] as string[] }],
  ])("is not converted: %s (CAL-174)", async (_what, data) => {
    const to = data.to.length ? data.to : [tokenFor(SEND_B)];
    seedSequence();
    vi.mocked(htmlToText).mockClear();

    const res = await send(payload({ to, html: "<div>remove me</div>" }));

    expect(res.body).toMatchObject({ matched: false });
    expect(htmlToText).not.toHaveBeenCalled();
  });
});

describe("the text of a reply (CAL-031)", () => {
  const HOUR = 60 * 60 * 1000;
  const firstSeen = (hoursAgo: number) =>
    fakeDb.client.resendWebhookEvent.update({
      where: { id: REPLY_ID },
      data: { receivedAt: new Date(Date.now() - hoursAgo * HOUR) },
    });
  const vendorError = (status: number) =>
    Object.assign(new Error("Jane <jane@prospect.test> remove me"), { name: "ResendError", status });

  beforeEach(() => seedSequence());

  it("is asked once by the event's email id and stored; no HTML is kept", async () => {
    await send(payload({ text: "Yes, call me", html: "<p>other</p>" }));
    expect(mail.get.mock.calls).toEqual([["inbound-email-with-text-0"]]);
    expect(replies()[0]).toMatchObject({ bodyText: "Yes, call me" });
    expect(replies()[0].bodyHtml ?? null).toBeNull();
  });

  it("comes from the HTML when the text part is blank", async () => {
    await send(payload({ text: " \r\n", html: "<div>remove me</div>" }));
    expect(replies()[0].bodyText).toBe("remove me");
  });

  it("is cut at 100,000 characters", async () => {
    await send(payload({ text: "x".repeat(200_000) }));
    expect(String(replies()[0].bodyText)).toHaveLength(100_000);
  });

  it("isn't asked for a reply that belongs to nobody, or one that is stored", async () => {
    await send(payload({ to: ["someone@reply.test"] }));
    expect(mail.get).not.toHaveBeenCalled();
    queueAdd.mockRejectedValueOnce(new Error("redis"));
    expect((await send(payload(), "msg_in_2")).status).toBe(500);
    expect((await send(payload(), "msg_in_2")).status).toBe(200);
    expect(mail.get).toHaveBeenCalledOnce();
  });

  const unread = () => fakeDb.rows("resendWebhookEvent").find((e) => e.id === `unread:${REPLY_ID}`);

  it.each([404, 429, 401, 500])("a %i: nothing stored or claimed, the person waits, and the next attempt goes on", async (status) => {
    mail.get.mockRejectedValueOnce(vendorError(status));
    const body = payload({ text: "remove me" });
    expect(await send(body)).toMatchObject({ status: 503, body: { error: "reply_text_unavailable" } });
    expect([replies(), queueAdd.mock.calls, processedAt() ?? null]).toEqual([[], [], null]);
    expect(fakeDb.rows("resendWebhookEvent").map((e) => e.id)).toEqual([REPLY_ID, `unread:${REPLY_ID}`]);
    expect((unread()!.processedAt as Date).getTime()).toBeGreaterThan(Date.now() + 11 * HOUR);
    expect(row("coldRecipient", "rcpt-1")).toEqual(recipient());
    expect(JSON.stringify(errorLog.mock.calls)).not.toMatch(/jane|remove me/i);

    expect((await send(body)).body).toEqual({ received: true, matched: true, replyId: REPLY_ID });
    expect(replies()[0].bodyText).toBe("remove me");
    expect([row("coldRecipient", "rcpt-1").status, totalReplied()]).toEqual(["REPLIED", 1]);
  });

  it("still unreadable at Resend's last attempts: stored without text, for a human", async () => {
    mail.get.mockRejectedValue(vendorError(500));
    await send();
    await firstSeen(8);
    expect((await send()).status).toBe(503);
    await firstSeen(17.5);
    expect((await send()).body).toEqual({ received: true, matched: true, replyId: REPLY_ID });
    expect(replies()[0].bodyText).toBe("");
    expect(row("coldRecipient", "rcpt-1").status).toBe("REPLIED");
    expect(unread()!.processedAt).toBeNull();
  });

  it("a reply that can't be read is stored, whatever else the person wrote", async () => {
    mail.get.mockRejectedValueOnce(vendorError(500));
    await send(payload(), SVIX_ID);
    await send(payload({ text: "Yes" }), "msg_in_2");
    await firstSeen(17.5);
    mail.get.mockRejectedValueOnce(vendorError(500));
    expect((await send(payload(), SVIX_ID)).body).toMatchObject({ matched: true, replyId: REPLY_ID });
    expect(replies().map((r) => r.bodyText)).toEqual(["Yes", ""]);
    expect(unread()!.processedAt).toBeNull();
  });

  it("the person waits from before the reply is stored until it is judged", async () => {
    queueAdd.mockRejectedValueOnce(new Error("redis"));
    expect((await send()).status).toBe(500);
    expect((unread()!.processedAt as Date).getTime()).toBeGreaterThan(Date.now() + 11 * HOUR);
    await send();
    expect((unread()!.processedAt as Date).getTime()).toBeGreaterThan(Date.now() + 11 * HOUR);
  });

  it("a second event of the same email leaves no wait of its own", async () => {
    await send(payload({ text: "Yes", email_id: "m" }));
    expect((await send(payload({ text: "Yes", email_id: "m" }), "msg_in_2")).body).toMatchObject({ duplicate: true });
    const second = fakeDb.rows("resendWebhookEvent").find((e) => e.id === "unread:inbound:msg_in_2")!;
    expect((second.processedAt as Date).getTime()).toBeLessThanOrEqual(Date.now());
  });

  it("after 20 replies of one person in a day, the next is stored unread and nothing more is sent", async () => {
    const seedReplies = (n: number, receivedAt: Date) => {
      for (let i = 0; i < n; i++) fakeDb.seed("coldReply", { id: `r${receivedAt.getTime()}-${i}`, recipientId: "rcpt-1", receivedAt });
    };
    seedReplies(30, new Date(Date.now() - 25 * HOUR));
    seedReplies(19, new Date());
    await send(payload({ text: "one" }));
    expect(mail.get).toHaveBeenCalledOnce();
    await send(payload({ text: "two" }), "msg_in_2");
    expect(mail.get).toHaveBeenCalledOnce();
    expect(fakeDb.rows("resendWebhookEvent").find((e) => e.id === "unread:inbound:msg_in_2")!.processedAt).toBeNull();
  });

  it("one email is read at a time, half a second apart; who waits too long comes back later", async () => {
    let open = 0;
    let most = 0;
    const starts: number[] = [];
    mail.get.mockImplementation(async () => {
      starts.push(performance.now());
      most = Math.max(most, ++open);
      await new Promise((r) => setTimeout(r, 1_500));
      open--;
      return { text: "Yes", html: "" };
    });
    const ids = ["msg_in_1", "msg_in_2", "msg_in_3", "msg_in_4", "msg_in_5"];
    const answers = await Promise.all(ids.map((id, i) => send(payload({ message_id: `<${i}@x>` }), id)));
    expect(most).toBe(1);
    expect(starts[1] - starts[0]).toBeGreaterThanOrEqual(1_990);
    expect(answers.map((a) => a.status).sort()).toEqual([200, 200, 200, 503, 503]);
  }, 15_000);

  it("too large: stored without text at once", async () => {
    mail.get.mockRejectedValue(Object.assign(new Error("x"), { name: "ResendTooLargeError" }));
    expect((await send()).status).toBe(200);
    expect(replies()[0].bodyText).toBe("");
  });
});

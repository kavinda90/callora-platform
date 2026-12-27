/**
 * Resend inbound parsing webhook — Wave C.
 *
 *   POST /api/cold-email/inbound/resend
 *
 * Resend POSTs a JSON payload for every email received at our inbound-parse
 * domain (e.g. replies@get-callora.com). The router:
 *   1. Verifies the Svix signature (`RESEND_INBOUND_SECRET`) and ignores
 *      anything other than `email.received`.
 *   2. Resolves which ColdSend (and therefore which org, recipient + sequence)
 *      this answers from the per-send reply token in the To/Cc/received_for
 *      addresses (lib/replyToken.ts, CAL-032). The From address is never an
 *      identity. No valid token, or tokens for several sends: recorded as
 *      unmatched (200 matched:false), nothing is written or paused.
 *   3. Reads the text from Resend: the event has none (CAL-031). If that fails,
 *      cold email and outreach to the person wait (lib/unreadReply.ts), and
 *      Resend sends the event again.
 *      Then writes a ColdReply row in OTHER (unclassified) state.
 *   4. Enqueues a `cold-reply` job for Gemini classification + Task/Deal
 *      hydration.
 *   5. Marks an active recipient REPLIED if sequence.stopOnReply is true (we do
 *      this immediately so no further sends fire while classification runs).
 *
 * Idempotency: keyed on the svix-id header ("inbound:<svix-id>") via
 * ResendWebhookEvent. The ColdReply id is derived from the same value, so a
 * retry after a partial failure never creates or counts a reply twice. Resend can
 * also send several events for one email (one per address it was sent to): the
 * email itself is claimed together with its reply, so only one is kept (CAL-041).
 *
 * Mounted on raw body (signature), same pattern as the outbound webhook.
 */

import crypto from "node:crypto";
import express, { type Request, type Response } from "express";
import { prisma, isOrgClosed } from "@callora/shared";
import { coldReplyQueue } from "../lib/queue.js";
import { cutText } from "../lib/mergeTags.js";
import { decodeSvixSecret, verifySvixSignature } from "../lib/svixVerify.js";
import { getServiceSecret } from "../config.js";
import { readReceivedText } from "../lib/receivedEmail.js";
import { replyRead, waitForReply } from "../lib/unreadReply.js";
import { looksLikeReplyToken, parseReplyToken } from "../lib/replyToken.js";
import { describeVendorError } from "../lib/vendorError.js";

const router = express.Router();

/** Its last two attempts come about 17.5 and 27.5 hours after the first. */
const STORE_ANYWAY_MS = 17 * 60 * 60 * 1000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Every string address in the fields a reply token can arrive in. */
function collectAddresses(data: Record<string, unknown>): string[] {
  const out: string[] = [];
  for (const field of [data.to, data.cc, data.received_for]) {
    if (typeof field === "string") out.push(field);
    else if (Array.isArray(field)) for (const v of field) if (typeof v === "string") out.push(v);
  }
  return out;
}

/**
 * The same for every event of one email, or null when it has no Message-ID. The
 * sender writes that id, so it only counts within one send, and together with the
 * rest: a mail program that repeats it must not hide a second, different reply.
 */
function mailClaimId(sendId: string, messageId: unknown, fromEmail: string, subject: string, text: string): string | null {
  if (typeof messageId !== "string" || !messageId.trim()) return null;
  const parts = JSON.stringify([sendId, messageId.trim(), fromEmail, subject, text]);
  return `inbound-mail:${crypto.createHash("sha256").update(parts).digest("hex")}`;
}

type Tx = Pick<typeof prisma, "resendWebhookEvent" | "coldReply" | "coldRecipient" | "coldSequence">;

type UnmatchedReason =
  | "no_token"
  | "invalid_token"
  | "multiple_tokens"
  | "send_not_found"
  | "org_closed"
  | "recipient_mismatch";

/** Record an unattributable reply: one log line (svix-id + reason only), mark processed, 200. */
async function unmatched(
  res: Response,
  eventId: string,
  svixId: string,
  reason: UnmatchedReason,
): Promise<Response> {
  console.warn(`[cold-email-inbound] unmatched svix-id=${svixId} reason=${reason}`);
  await markProcessed(eventId);
  return res.status(200).json({ received: true, matched: false });
}

async function markProcessed(eventId: string): Promise<void> {
  await prisma.resendWebhookEvent.update({
    where: { id: eventId },
    data: { processedAt: new Date() },
  });
}

/**
 * What the person wrote; "" for a mail without text. `later`: at Resend's next
 * attempt. `never`: the reply is stored without it, for a human.
 */
async function readReply(emailId: unknown, svixId: string, firstSeen: Date): Promise<{ text: string } | "later" | "never"> {
  try {
    return { text: await readReceivedText(emailId) };
  } catch (err) {
    const giveUp = (err as Error | null)?.name === "ResendTooLargeError" || Date.now() - firstSeen.getTime() >= STORE_ANYWAY_MS;
    console.error(
      `[cold-email-inbound] text not read svix-id=${svixId} ${giveUp ? "stored without it" : "tried again later"}`,
      describeVendorError(err),
    );
    return giveUp ? "never" : "later";
  }
}

/** Hand the reply to the classifier, then close out the event. Safe to repeat. */
async function enqueueAndFinish(eventId: string, replyId: string, known: { late?: boolean; paused?: boolean } = {}): Promise<void> {
  await coldReplyQueue.add(
    "classify",
    { replyId, ...known },
    // BullMQ rejects most custom job ids that contain ":", so strip them all.
    { jobId: `classify-${replyId.replace(/:/g, "-")}` },
  );
  await markProcessed(eventId);
}

router.post(
  "/resend",
  express.raw({ type: "*/*", limit: "5mb" }),
  async (req: Request, res: Response) => {
    let key: Buffer;
    try {
      key = decodeSvixSecret(await getServiceSecret("RESEND_INBOUND_SECRET"));
    } catch {
      console.error("[cold-email-inbound] RESEND_INBOUND_SECRET is missing or malformed");
      return res.status(500).json({ error: "RESEND_INBOUND_SECRET not set" });
    }

    const raw = req.body as unknown;
    if (!Buffer.isBuffer(raw)) return res.status(400).json({ error: "invalid_body" });

    const verification = verifySvixSignature({ rawBody: raw, headers: req.headers, key });
    if (!verification.ok) {
      return res.status(400).json({ error: "invalid_signature" });
    }

    let event: unknown;
    try {
      event = JSON.parse(raw.toString("utf8"));
    } catch {
      return res.status(400).json({ error: "invalid_json" });
    }
    if (!isRecord(event)) return res.status(400).json({ error: "invalid_json" });

    const eventId = `inbound:${verification.id}`;
    const type = typeof event.type === "string" ? event.type : "unknown";

    try {
      const existing = await prisma.resendWebhookEvent.findUnique({ where: { id: eventId } });
      if (existing?.processedAt) {
        return res.status(200).json({ received: true, idempotent: true });
      }
      const seen = await prisma.resendWebhookEvent.upsert({
        where: { id: eventId },
        update: { type },
        create: { id: eventId, type },
      });

      if (type !== "email.received") {
        await markProcessed(eventId);
        return res.status(200).json({ received: true, ignored: true });
      }

      // An earlier attempt may have stored the reply and then failed. Check
      // before matching: that attempt may have paused the recipient, which
      // would make this reply look like a late one.
      const replyId = eventId;
      const storedReply = await prisma.coldReply.findUnique({ where: { id: replyId } });
      if (storedReply) {
        await enqueueAndFinish(eventId, replyId);
        return res.status(200).json({ received: true, matched: true, replyId });
      }

      // Inbound payload shape (kept loose because Resend may evolve it).
      const data = (event.data ?? event) as Record<string, unknown>;
      const rawFrom = String(data.from ?? data.from_email ?? "");
      // "Name <addr>" → addr. Anchored to the end so a display name can't spoof it.
      const fromEmail = (rawFrom.match(/<([^<>]*)>\s*$/)?.[1] ?? rawFrom).trim().toLowerCase();
      const subject = String(data.subject ?? "");

      if (!fromEmail) {
        return res.status(400).json({ error: "missing_from" });
      }

      // Attribution: only a verified per-send token counts. The org comes from our
      // own ColdSend row, never from the payload, the From address or the domain.
      const addresses = collectAddresses(data);
      const sendIds = new Set<string>();
      for (const addr of addresses) {
        const id = parseReplyToken(addr);
        if (id) sendIds.add(id);
      }
      if (sendIds.size === 0) {
        const reason = addresses.some(looksLikeReplyToken) ? "invalid_token" : "no_token";
        return await unmatched(res, eventId, verification.id, reason);
      }
      if (sendIds.size > 1) {
        return await unmatched(res, eventId, verification.id, "multiple_tokens");
      }
      const [sendId] = [...sendIds];

      const coldSend = await prisma.coldSend.findUnique({ where: { id: sendId } });
      if (!coldSend) return await unmatched(res, eventId, verification.id, "send_not_found");
      // Store nothing new for an organisation that is being deleted (CAL-070).
      // A failed lookup throws: 500, and Resend delivers the reply again.
      if (await isOrgClosed(coldSend.organizationId)) {
        return await unmatched(res, eventId, verification.id, "org_closed");
      }

      const recipient = await prisma.coldRecipient.findUnique({
        where: { id: coldSend.recipientId },
      });
      if (
        !recipient ||
        recipient.organizationId !== coldSend.organizationId ||
        recipient.sequenceId !== coldSend.sequenceId
      ) {
        return await unmatched(res, eventId, verification.id, "recipient_mismatch");
      }
      // Someone who has replied before, or was sent every step, may still ask us
      // to stop. Such a late reply is only read for that (CAL-181, CAL-051).
      const late = recipient.status !== "ACTIVE" && recipient.status !== "PENDING";

      // Pause the recipient immediately if the sequence stops on reply.
      const seq = await prisma.coldSequence.findUnique({
        where: { id: recipient.sequenceId },
        select: { stopOnReply: true, organizationId: true },
      });
      if (!seq || seq.organizationId !== recipient.organizationId) {
        return await unmatched(res, eventId, verification.id, "recipient_mismatch");
      }

      // Only for an attributed reply: anyone can send mail to the reply domain.
      // Before the claim, which covers the text.
      const read = await readReply(data.email_id, verification.id, seen.receivedAt);
      if (read === "later" || read === "never") {
        // It may ask us to stop.
        await waitForReply(replyId, recipient.organizationId, recipient.email, read === "never");
        if (read === "later") return res.status(503).json({ error: "reply_text_unavailable" });
        // Another event of the same email may have brought its text.
        const other = await prisma.coldReply.findFirst({
          where: {
            sendId: coldSend.id,
            fromEmail: cutText(fromEmail, Infinity),
            subject: cutText(subject, Infinity),
            bodyText: { not: "" },
            receivedAt: { gte: new Date(seen.receivedAt.getTime() - 60_000) },
          },
          select: { id: true },
        });
        if (other) {
          await replyRead(replyId);
          await markProcessed(eventId);
          return res.status(200).json({ received: true, matched: true, duplicate: true });
        }
      }
      const bodyText = typeof read === "string" ? "" : read.text;

      const claimId = mailClaimId(coldSend.id, data.message_id, fromEmail, subject, bodyText);

      // All-or-nothing, so the stored reply proves the counters were applied.
      const stored = await prisma.$transaction(async (tx: Tx) => {
        if (claimId) {
          // Waits for another event of the same email that is being stored now.
          const { count } = await tx.resendWebhookEvent.createMany({
            data: [{ id: claimId, type: "inbound.mail", processedAt: new Date() }],
            skipDuplicates: true,
          });
          if (!count) return null;
        }
        await tx.coldReply.create({
          data: {
            id: replyId,
            sequenceId: recipient.sequenceId,
            recipientId: recipient.id,
            organizationId: recipient.organizationId,
            sendId: coldSend.id,
            // What the database refuses would lose the reply on every delivery.
            fromEmail: cutText(fromEmail, Infinity),
            subject: cutText(subject, Infinity),
            bodyText,
          },
        });
        if (!seq.stopOnReply) return { late, paused: false };
        // Another reply may have paused or resumed them since we looked: count once.
        const { count } = await tx.coldRecipient.updateMany({
          where: { id: recipient.id, status: { in: ["ACTIVE", "PENDING"] } },
          data: { status: "REPLIED", nextSendAt: null },
        });
        if (!count) return { late, paused: false };
        await tx.coldSequence.update({
          where: { id: recipient.sequenceId },
          data: { totalReplied: { increment: 1 } },
        });
        return { late: false, paused: true };
      });
      if (typeof read !== "string") await replyRead(replyId);
      if (!stored) {
        // The event that stored it also queues it.
        await markProcessed(eventId);
        return res.status(200).json({ received: true, matched: true, duplicate: true });
      }

      await enqueueAndFinish(eventId, replyId, stored);
      return res.status(200).json({ received: true, matched: true, replyId });
    } catch (err: unknown) {
      console.error("[cold-email-inbound] handler error:", describeVendorError(err));
      return res.status(500).json({ error: "internal_error" });
    }
  },
);

export default router;

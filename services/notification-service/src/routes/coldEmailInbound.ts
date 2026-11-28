/**
 * Resend inbound parsing webhook — Wave C.
 *
 *   POST /api/cold-email/inbound/resend
 *
 * Resend POSTs a JSON payload for every email received at our inbound-parse
 * domain (e.g. replies@get-callora.com). The router:
 *   1. Verifies the Svix signature (`RESEND_INBOUND_SECRET`) and ignores
 *      anything other than `email.received`.
 *   2. Resolves which ColdSend (and therefore which recipient + sequence)
 *      this is a reply to — via `In-Reply-To` / `References` headers, then
 *      fall back to (fromEmail, sender domain) lookup.
 *   3. Writes a ColdReply row in OTHER (unclassified) state.
 *   4. Enqueues a `cold-reply` job for Gemini classification + Task/Deal
 *      hydration.
 *   5. Marks the recipient REPLIED if sequence.stopOnReply is true (we do
 *      this immediately so no further sends fire while classification runs).
 *
 * Idempotency: keyed on the svix-id header ("inbound:<svix-id>") via
 * ResendWebhookEvent. The ColdReply id is derived from the same value, so a
 * retry after a partial failure never creates or counts a reply twice.
 *
 * Mounted on raw body (signature), same pattern as the outbound webhook.
 */

import express, { type Request, type Response } from "express";
import { prisma } from "@callora/shared";
import { coldReplyQueue } from "../lib/queue.js";
import { decodeSvixSecret, verifySvixSignature } from "../lib/svixVerify.js";
import { getServiceSecret } from "../config.js";

const router = express.Router();

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function extractMessageIds(headers: Record<string, string> = {}): string[] {
  const out: string[] = [];
  for (const key of ["in-reply-to", "In-Reply-To", "references", "References"]) {
    const v = headers[key];
    if (!v) continue;
    const matches = v.match(/<([^<>\s]+)>/g) ?? [];
    for (const m of matches) out.push(m.slice(1, -1).split("@")[0]);
  }
  return out;
}

function htmlToText(html: string): string {
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, "")
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/p>/gi, "\n\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

async function markProcessed(eventId: string): Promise<void> {
  await prisma.resendWebhookEvent.update({
    where: { id: eventId },
    data: { processedAt: new Date() },
  });
}

/** Hand the reply to the classifier, then close out the event. Safe to repeat. */
async function enqueueAndFinish(eventId: string, replyId: string): Promise<void> {
  await coldReplyQueue.add(
    "classify",
    { replyId },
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
      await prisma.resendWebhookEvent.upsert({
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
      // would make the ACTIVE/PENDING fallback below miss it.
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
      const bodyHtml = (data.html ?? data.body_html ?? "") as string;
      const bodyText =
        (data.text as string | undefined) ||
        (data.body_text as string | undefined) ||
        (bodyHtml ? htmlToText(bodyHtml) : "");
      const headers = (data.headers ?? {}) as Record<string, string>;

      if (!fromEmail) {
        return res.status(400).json({ error: "missing_from" });
      }

      // Match the outbound ColdSend by Message-ID header chain. providerMessageId
      // was the Resend id we recorded, which surfaces as <id@resend.dev> in
      // the In-Reply-To / References headers of the reply.
      const candidateIds = extractMessageIds(headers);
      let coldSend = null as Awaited<ReturnType<typeof prisma.coldSend.findFirst>>;
      if (candidateIds.length) {
        coldSend = await prisma.coldSend.findFirst({
          where: { providerMessageId: { in: candidateIds } },
          orderBy: { createdAt: "desc" },
        });
      }

      // Fallback — match by recipient email.
      let recipient: Awaited<ReturnType<typeof prisma.coldRecipient.findFirst>> = null;
      if (coldSend) {
        recipient = await prisma.coldRecipient.findUnique({
          where: { id: coldSend.recipientId },
        });
      }
      if (!recipient) {
        recipient = await prisma.coldRecipient.findFirst({
          where: {
            email: fromEmail,
            status: { in: ["ACTIVE", "PENDING"] },
          },
          orderBy: { updatedAt: "desc" },
        });
      }

      if (!recipient) {
        // Unmatched reply — return 200 so Resend doesn't retry.
        // Operators can build an ops view over unmatched events later.
        await markProcessed(eventId);
        return res.status(200).json({ received: true, matched: false });
      }

      // Pause the recipient immediately if the sequence stops on reply.
      const seq = await prisma.coldSequence.findUnique({
        where: { id: recipient.sequenceId },
        select: { stopOnReply: true },
      });

      // All-or-nothing, so the stored reply proves the counters were applied.
      await prisma.$transaction([
        prisma.coldReply.create({
          data: {
            id: replyId,
            sequenceId: recipient.sequenceId,
            recipientId: recipient.id,
            organizationId: recipient.organizationId,
            sendId: coldSend?.id ?? null,
            fromEmail,
            subject,
            bodyText,
            bodyHtml: bodyHtml || null,
          },
        }),
        ...(seq?.stopOnReply
          ? [
              prisma.coldRecipient.update({
                where: { id: recipient.id },
                data: { status: "REPLIED", nextSendAt: null },
              }),
              prisma.coldSequence.update({
                where: { id: recipient.sequenceId },
                data: { totalReplied: { increment: 1 } },
              }),
            ]
          : []),
      ]);

      await enqueueAndFinish(eventId, replyId);
      return res.status(200).json({ received: true, matched: true, replyId });
    } catch (err: unknown) {
      console.error("[cold-email-inbound] handler error:", err);
      return res.status(500).json({ error: "internal_error" });
    }
  },
);

export default router;

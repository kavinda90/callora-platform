/**
 * Resend inbound parsing webhook — Wave C.
 *
 *   POST /api/cold-email/inbound/resend
 *
 * Resend POSTs a JSON payload for every email received at our inbound-parse
 * domain (e.g. replies@get-callora.com). The router:
 *   1. Verifies HMAC signature (`RESEND_INBOUND_SECRET`).
 *   2. Resolves which ColdSend (and therefore which recipient + sequence)
 *      this is a reply to — via `In-Reply-To` / `References` headers, then
 *      fall back to (fromEmail, sender domain) lookup.
 *   3. Writes a ColdReply row in OTHER (unclassified) state.
 *   4. Enqueues a `cold-reply` job for Gemini classification + Task/Deal
 *      hydration.
 *   5. Marks the recipient REPLIED if sequence.stopOnReply is true (we do
 *      this immediately so no further sends fire while classification runs).
 *
 * Mounted on raw body (HMAC), same pattern as the outbound webhook.
 */

import express, { type Request, type Response } from "express";
import crypto from "node:crypto";
import { prisma } from "@callora/shared";
import { coldReplyQueue } from "../lib/queue.js";
import { getServiceSecret } from "../config.js";

const router = express.Router();

function verifySignature(
  rawBody: Buffer,
  signature: string | undefined,
  secret: string,
): boolean {
  if (!signature) return false;
  const expected = crypto
    .createHmac("sha256", secret)
    .update(rawBody)
    .digest("hex");
  const sig = signature.startsWith("sha256=")
    ? signature.slice(7)
    : signature;
  if (sig.length !== expected.length) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected));
  } catch {
    return false;
  }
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

router.post(
  "/resend",
  express.raw({ type: "*/*", limit: "5mb" }),
  async (req: Request, res: Response) => {
    let secret: string;
    try {
      secret = await getServiceSecret("RESEND_INBOUND_SECRET");
    } catch {
      return res.status(500).json({ error: "RESEND_INBOUND_SECRET not set" });
    }
    if (!secret) return res.status(500).json({ error: "RESEND_INBOUND_SECRET not set" });

    const raw = req.body as Buffer;
    if (!Buffer.isBuffer(raw)) return res.status(400).json({ error: "invalid_body" });

    const signature =
      (req.headers["resend-signature"] as string | undefined) ||
      (req.headers["x-resend-signature"] as string | undefined) ||
      (req.headers["svix-signature"] as string | undefined);
    if (!verifySignature(raw, signature, secret)) {
      return res.status(400).json({ error: "invalid_signature" });
    }

    let event: Record<string, unknown>;
    try {
      event = JSON.parse(raw.toString("utf8"));
    } catch {
      return res.status(400).json({ error: "invalid_json" });
    }

    // Inbound payload shape (kept loose because Resend may evolve it).
    const data = (event.data ?? event) as Record<string, unknown>;
    const fromEmail = String(data.from ?? data.from_email ?? "").toLowerCase();
    const toEmail = String(data.to ?? data.to_email ?? "").toLowerCase();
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

    // Fallback — match by recipient email + sender mailbox (toEmail).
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
      // Unmatched reply — log and return 200 so Resend doesn't retry.
      // Operators can build an ops view over unmatched events later.
      return res.status(200).json({ received: true, matched: false });
    }

    const reply = await prisma.coldReply.create({
      data: {
        sequenceId: recipient.sequenceId,
        recipientId: recipient.id,
        organizationId: recipient.organizationId,
        sendId: coldSend?.id ?? null,
        fromEmail,
        subject,
        bodyText,
        bodyHtml: bodyHtml || null,
      },
    });

    // Pause the recipient immediately if the sequence stops on reply.
    const seq = await prisma.coldSequence.findUnique({
      where: { id: recipient.sequenceId },
      select: { stopOnReply: true },
    });
    if (seq?.stopOnReply) {
      await prisma.coldRecipient.update({
        where: { id: recipient.id },
        data: { status: "REPLIED", nextSendAt: null },
      });
      await prisma.coldSequence.update({
        where: { id: recipient.sequenceId },
        data: { totalReplied: { increment: 1 } },
      });
    }

    await coldReplyQueue.add(
      "classify",
      { replyId: reply.id },
      { jobId: `classify:${reply.id}` },
    );

    res.status(200).json({ received: true, matched: true, replyId: reply.id });
  },
);

export default router;

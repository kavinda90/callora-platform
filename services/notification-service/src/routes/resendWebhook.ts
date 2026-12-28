/**
 * Resend webhook — ported from backend/src/routes/resendWebhook.ts.
 *
 *   POST /api/email/webhook/resend
 *
 * MUST be mounted BEFORE express.json() — raw body is required for Svix
 * signature verification. See app.ts.
 *
 * Idempotency: keyed on the svix-id header ("email:<svix-id>") via
 * ResendWebhookEvent.
 */
import express, { Request, Response } from "express";
import { prisma, describeVendorError } from "@callora/shared";
import { emitTenantEvent } from "../lib/webhookEmit.js";
import { planColdSendEvent, applyColdSendPlan } from "../lib/coldSendEvents.js";
import { upsertSuppression } from "../lib/suppression.js";
import { classifyBounce } from "../lib/bounceType.js";
import { findOwningRows, attributeResendEvent } from "../lib/resendAttribution.js";
import { decodeSvixSecret, verifySvixSignature } from "../lib/svixVerify.js";
import { getServiceSecret } from "../config.js";
import { EMAIL_SEND_ORDER, mayBecome } from "../lib/emailStatus.js";

const router = express.Router();

const UNSUBSCRIBED = { time: "unsubscribedAt", status: "UNSUBSCRIBED", counter: "totalUnsubscribed" } as const;
/** What an event changes on a campaign email and its campaign. */
const CAMPAIGN_OUTCOMES: Partial<
  Record<string, { time: string; status: (typeof EMAIL_SEND_ORDER)[number]; counter: string }>
> = {
  "email.delivered": { time: "deliveredAt", status: "DELIVERED", counter: "totalDelivered" },
  "email.opened": { time: "openedAt", status: "OPENED", counter: "totalOpened" },
  "email.clicked": { time: "clickedAt", status: "CLICKED", counter: "totalClicked" },
  "email.bounced": { time: "bouncedAt", status: "BOUNCED", counter: "totalBounced" },
  "email.complained": { time: "complainedAt", status: "COMPLAINED", counter: "totalComplained" },
  "email.unsubscribed": UNSUBSCRIBED,
  "contact.unsubscribed": UNSUBSCRIBED,
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}

router.post(
  "/webhook/resend",
  express.raw({ type: "*/*", limit: "1mb" }),
  async (req: Request, res: Response) => {
    let key: Buffer;
    try {
      key = decodeSvixSecret(await getServiceSecret("RESEND_WEBHOOK_SECRET"));
    } catch {
      console.error("[resend-webhook] RESEND_WEBHOOK_SECRET is missing or malformed");
      return res.status(500).json({ error: "RESEND_WEBHOOK_SECRET not set" });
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

    const eventId = `email:${verification.id}`;
    const type = asString(event.type) ?? "unknown";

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

      const data = isRecord(event.data) ? event.data : {};

      // Only a permanent bounce has effects (D-005). Delays and other bounces
      // are marked processed here and change nothing else.
      const bounce = type === "email.bounced" ? classifyBounce(data) : null;
      if (bounce?.kind === "unrecognised") {
        console.warn("[resend-webhook] unrecognised bounce type, not suppressing:", {
          eventId,
          problem: bounce.problem,
          ...(bounce.value ? { value: bounce.value } : {}),
        });
      }
      if (type === "email.delivery_delayed" || (bounce && bounce.kind !== "permanent")) {
        await prisma.resendWebhookEvent.update({
          where: { id: eventId },
          data: { processedAt: new Date() },
        });
        return res.status(200).json({ received: true });
      }

      const firstTo: unknown = Array.isArray(data.to) ? data.to[0] : data.to;
      const providerMessageId =
        asString(data.email_id) ?? asString(data.id) ?? asString(data.message_id);

      // All ownership lookups finish before any outcome write (CAL-038).
      const rows = await findOwningRows(providerMessageId, type);
      const owner = attributeResendEvent(rows, asString(firstTo));
      if (owner.kind === "conflicting") {
        // Ids and counts only: no address, payload or message id.
        console.error("[resend-webhook] conflicting ownership for event:", {
          eventId,
          type,
          coldSend: rows.coldSend ? 1 : 0,
          emailSend: rows.emailSend ? 1 : 0,
          emailLog: rows.emailLogs.length,
        });
      }
      // EmailLog status changes only when the matched rows agree on an owner.
      const logIds =
        owner.kind === "org" || owner.kind === "platform" ? rows.emailLogs.map((log) => log.id) : [];
      const setLogStatus = async (status: "DELIVERED" | "BOUNCED" | "COMPLAINED"): Promise<void> => {
        if (logIds.length === 0) return;
        await prisma.emailLog.updateMany({ where: { id: { in: logIds }, ...mayBecome(EMAIL_SEND_ORDER, status) }, data: { status } });
      };

      if (type === "email.bounced") {
        if (owner.address) {
          await upsertSuppression({
            email: owner.address,
            organizationId: owner.organizationId,
            reason: "BOUNCED",
            source: "RESEND_WEBHOOK",
          });
        }
        await setLogStatus("BOUNCED");
      } else if (type === "email.complained") {
        if (owner.address) {
          await upsertSuppression({
            email: owner.address,
            organizationId: null,
            reason: "COMPLAINED",
            source: "RESEND_WEBHOOK",
          });
        }
        await setLogStatus("COMPLAINED");
      } else if (type === "email.delivered") {
        await setLogStatus("DELIVERED");
      }

      // ---------------------------------------------------------------
      // Cold-email send mapping (Wave B). ColdSend stores the same
      // providerMessageId (Resend message id) — match first; if no row,
      // fall through to legacy EmailSend handling below.
      // ---------------------------------------------------------------
      if (providerMessageId) {
        const { coldSend, emailSend: send } = rows;
        if (coldSend) {
          const now = new Date();
          const plan = planColdSendEvent(coldSend, type, now);
          if (plan) await applyColdSendPlan(coldSend, plan, now);
          await prisma.resendWebhookEvent.update({
            where: { id: eventId },
            data: { processedAt: new Date() },
          });
          return res.status(200).json({ received: true, kind: "cold" });
        }

        if (send) {
          const now = new Date();
          const outcome = CAMPAIGN_OUTCOMES[type];
          if (outcome) {
            const { time, status, counter } = outcome;
            await prisma.$transaction(async (tx: Pick<typeof prisma, "emailSend" | "emailCampaign">) => {
              // The first event of its kind counts, also when two arrive together.
              const first = await tx.emailSend.updateMany({ where: { id: send.id, [time]: null }, data: { [time]: now } });
              if (!first.count) return;
              await tx.emailSend.updateMany({
                where: { id: send.id, ...mayBecome(EMAIL_SEND_ORDER, status) },
                data: { status },
              });
              await tx.emailCampaign.update({ where: { id: send.campaignId }, data: { [counter]: { increment: 1 } } });
            });
          }
        }
      }

      if (owner.organizationId && (type === "email.opened" || type === "email.clicked")) {
        await emitTenantEvent(
          owner.organizationId,
          type === "email.opened" ? "EMAIL_OPENED" : "EMAIL_CLICKED",
          {
            recipient: owner.address,
            providerMessageId: providerMessageId ?? null,
          }
        );
      }

      await prisma.resendWebhookEvent.update({
        where: { id: eventId },
        data: { processedAt: new Date() },
      });

      return res.status(200).json({ received: true });
    } catch (err: unknown) {
      console.error("[resend-webhook] handler error:", describeVendorError(err));
      return res.status(500).json({ error: "internal_error" });
    }
  }
);

export default router;

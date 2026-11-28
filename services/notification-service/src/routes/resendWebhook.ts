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
import { prisma } from "@callora/shared";
import { emitTenantEvent } from "../lib/webhookEmit.js";
import { upsertSuppression } from "../lib/suppression.js";
import { decodeSvixSecret, verifySvixSignature } from "../lib/svixVerify.js";
import { getServiceSecret } from "../config.js";

const router = express.Router();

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
      const firstTo: unknown = Array.isArray(data.to) ? data.to[0] : data.to;
      const providerMessageId =
        asString(data.email_id) ?? asString(data.id) ?? asString(data.message_id);

      const sentLog = providerMessageId
        ? await prisma.emailLog.findFirst({ where: { providerMessageId } })
        : null;
      const recipient = (sentLog?.recipient || asString(firstTo) || "").toLowerCase();

      let emailLog = sentLog;
      if (!emailLog && recipient) {
        emailLog = await prisma.emailLog.findFirst({
          where: { recipient },
          orderBy: { createdAt: "desc" },
        });
      }
      const orgId = emailLog?.organizationId ?? null;

      if (type === "email.bounced" || type === "email.delivery_delayed") {
        if (recipient) {
          await upsertSuppression({
            email: recipient,
            organizationId: orgId,
            reason: "BOUNCED",
            source: "RESEND_WEBHOOK",
          });
        }
        if (emailLog) {
          await prisma.emailLog.update({ where: { id: emailLog.id }, data: { status: "BOUNCED" } });
        }
      } else if (type === "email.complained") {
        if (recipient) {
          await upsertSuppression({
            email: recipient,
            organizationId: null,
            reason: "COMPLAINED",
            source: "RESEND_WEBHOOK",
          });
        }
        if (emailLog) {
          await prisma.emailLog.update({ where: { id: emailLog.id }, data: { status: "COMPLAINED" } });
        }
      } else if (type === "email.delivered" && emailLog) {
        await prisma.emailLog.update({ where: { id: emailLog.id }, data: { status: "DELIVERED" } });
      }

      // ---------------------------------------------------------------
      // Cold-email send mapping (Wave B). ColdSend stores the same
      // providerMessageId (Resend message id) — match first; if no row,
      // fall through to legacy EmailSend handling below.
      // ---------------------------------------------------------------
      if (providerMessageId) {
        const coldSend = await prisma.coldSend.findUnique({
          where: { providerMessageId },
        });
        if (coldSend) {
          const now = new Date();
          let coldUpdate: Record<string, unknown> | null = null;
          let seqField: string | null = null;
          let stopRecipient: "BOUNCED" | "REPLIED" | "UNSUBSCRIBED" | null = null;
          let domainPenalty: "bounce" | "complaint" | null = null;

          if (type === "email.delivered" && !coldSend.deliveredAt) {
            coldUpdate = { deliveredAt: now, status: "DELIVERED" };
            seqField = "totalDelivered";
          } else if (type === "email.opened" && !coldSend.openedAt) {
            coldUpdate = { openedAt: now, status: "OPENED", openCount: { increment: 1 } };
            seqField = "totalOpened";
          } else if (type === "email.clicked" && !coldSend.clickedAt) {
            coldUpdate = { clickedAt: now, status: "CLICKED", clickCount: { increment: 1 } };
            seqField = "totalClicked";
          } else if (type === "email.bounced" && !coldSend.bouncedAt) {
            coldUpdate = { bouncedAt: now, status: "BOUNCED" };
            seqField = "totalBounced";
            stopRecipient = "BOUNCED";
            domainPenalty = "bounce";
          } else if (type === "email.complained" && !coldSend.complainedAt) {
            coldUpdate = { complainedAt: now, status: "COMPLAINED" };
            seqField = "totalComplained";
            stopRecipient = "UNSUBSCRIBED";
            domainPenalty = "complaint";
          } else if (
            (type === "email.unsubscribed" || type === "contact.unsubscribed") &&
            coldSend.status !== "BOUNCED"
          ) {
            coldUpdate = { status: "BOUNCED" };
            seqField = "totalUnsubscribed";
            stopRecipient = "UNSUBSCRIBED";
          }

          if (coldUpdate) {
            await prisma.coldSend.update({
              where: { id: coldSend.id },
              data: coldUpdate,
            });
            if (seqField) {
              await prisma.coldSequence.update({
                where: { id: coldSend.sequenceId },
                data: { [seqField]: { increment: 1 } } as never,
              });
            }
            if (stopRecipient) {
              await prisma.coldRecipient.update({
                where: { id: coldSend.recipientId },
                data: { status: stopRecipient, nextSendAt: null },
              });
            }
            // Domain reputation penalty + auto-cooldown.
            if (domainPenalty && coldSend.senderId) {
              const sender = await prisma.coldEmailSender.findUnique({
                where: { id: coldSend.senderId },
                include: { domain: true },
              });
              if (sender) {
                const penalty = domainPenalty === "complaint" ? 10 : 2;
                const newScore = Math.max(0, sender.domain.reputationScore - penalty);
                const cooldown = newScore < 50;
                await prisma.coldEmailDomain.update({
                  where: { id: sender.domain.id },
                  data: {
                    reputationScore: newScore,
                    ...(cooldown
                      ? {
                          status: "COOLDOWN",
                          cooldownUntil: new Date(Date.now() + 24 * 60 * 60 * 1000),
                        }
                      : {}),
                  },
                });
              }
            }
          }
          await prisma.resendWebhookEvent.update({
            where: { id: eventId },
            data: { processedAt: new Date() },
          });
          return res.status(200).json({ received: true, kind: "cold" });
        }

        const send = await prisma.emailSend.findUnique({
          where: { providerMessageId },
        });
        if (send) {
          const now = new Date();
          let sendUpdate: any = null;
          let campaignField: string | null = null;
          if (type === "email.delivered" && !send.deliveredAt) {
            sendUpdate = { deliveredAt: now, status: "DELIVERED" };
            campaignField = "totalDelivered";
          } else if (type === "email.opened" && !send.openedAt) {
            sendUpdate = { openedAt: now, status: "OPENED" };
            campaignField = "totalOpened";
          } else if (type === "email.clicked" && !send.clickedAt) {
            sendUpdate = { clickedAt: now, status: "CLICKED" };
            campaignField = "totalClicked";
          } else if (type === "email.bounced" && !send.bouncedAt) {
            sendUpdate = { bouncedAt: now, status: "BOUNCED" };
            campaignField = "totalBounced";
          } else if (type === "email.complained" && !send.complainedAt) {
            sendUpdate = { complainedAt: now, status: "COMPLAINED" };
            campaignField = "totalComplained";
          } else if (
            (type === "email.unsubscribed" || type === "contact.unsubscribed") &&
            !send.unsubscribedAt
          ) {
            sendUpdate = { unsubscribedAt: now, status: "UNSUBSCRIBED" };
            campaignField = "totalUnsubscribed";
          }
          if (sendUpdate) {
            await prisma.emailSend.update({ where: { id: send.id }, data: sendUpdate });
            if (campaignField) {
              await prisma.emailCampaign.update({
                where: { id: send.campaignId },
                data: { [campaignField]: { increment: 1 } } as any,
              });
            }
          }
        }
      }

      if (orgId && (type === "email.opened" || type === "email.clicked")) {
        await emitTenantEvent(
          orgId,
          type === "email.opened" ? "EMAIL_OPENED" : "EMAIL_CLICKED",
          {
            recipient,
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
      console.error("[resend-webhook] handler error:", err);
      return res.status(500).json({ error: "internal_error" });
    }
  }
);

export default router;

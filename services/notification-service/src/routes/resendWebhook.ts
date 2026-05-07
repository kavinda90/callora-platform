/**
 * Resend webhook — ported from backend/src/routes/resendWebhook.ts.
 *
 *   POST /api/email/webhook/resend
 *
 * MUST be mounted BEFORE express.json() — raw body is required for HMAC
 * signature verification. See app.ts.
 *
 * Idempotency: keyed on Resend's event id via ResendWebhookEvent.
 */
import express, { Request, Response } from "express";
import crypto from "node:crypto";
import { prisma } from "@callora/shared";
import { emitTenantEvent } from "../lib/webhookEmit.js";
import { getServiceSecretSync } from "../config.js";

const router = express.Router();

function verifySignature(rawBody: Buffer, signature: string | undefined, secret: string): boolean {
  if (!signature) return false;
  const expected = crypto.createHmac("sha256", secret).update(rawBody).digest("hex");
  const sig = signature.startsWith("sha256=") ? signature.slice(7) : signature;
  if (sig.length !== expected.length) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected));
  } catch {
    return false;
  }
}

router.post(
  "/webhook/resend",
  express.raw({ type: "*/*", limit: "1mb" }),
  async (req: Request, res: Response) => {
    let secret: string;
    try {
      secret = getServiceSecretSync("RESEND_WEBHOOK_SECRET");
    } catch {
      return res.status(500).json({ error: "RESEND_WEBHOOK_SECRET not set" });
    }
    if (!secret) return res.status(500).json({ error: "RESEND_WEBHOOK_SECRET not set" });

    const raw = req.body as Buffer;
    if (!Buffer.isBuffer(raw)) return res.status(400).json({ error: "invalid_body" });

    const signature =
      (req.headers["resend-signature"] as string | undefined) ||
      (req.headers["x-resend-signature"] as string | undefined) ||
      (req.headers["svix-signature"] as string | undefined);

    if (!verifySignature(raw, signature, secret)) {
      return res.status(400).json({ error: "invalid_signature" });
    }

    let event: any;
    try {
      event = JSON.parse(raw.toString("utf8"));
    } catch {
      return res.status(400).json({ error: "invalid_json" });
    }

    const eventId: string | undefined = event?.id || event?.data?.id || event?.data?.email_id;
    const type: string = event?.type || "unknown";
    if (!eventId) return res.status(400).json({ error: "missing_event_id" });

    const existing = await prisma.resendWebhookEvent.findUnique({ where: { id: eventId } });
    if (existing?.processedAt) {
      return res.status(200).json({ received: true, idempotent: true });
    }
    await prisma.resendWebhookEvent.upsert({
      where: { id: eventId },
      update: { type },
      create: { id: eventId, type },
    });

    try {
      const data = event?.data ?? {};
      const recipient: string = (data.to || data.email || "").toString().toLowerCase();
      const providerMessageId: string | undefined = data.email_id || data.id || data.message_id;

      let emailLog = providerMessageId
        ? await prisma.emailLog.findFirst({ where: { providerMessageId } })
        : null;
      if (!emailLog && recipient) {
        emailLog = await prisma.emailLog.findFirst({
          where: { recipient },
          orderBy: { createdAt: "desc" },
        });
      }
      const orgId = emailLog?.organizationId ?? null;

      if (type === "email.bounced" || type === "email.delivery_delayed") {
        if (recipient) {
          await prisma.emailSuppression.upsert({
            where: { email_organizationId: { email: recipient, organizationId: orgId as string } },
            update: { reason: "BOUNCED", source: "RESEND_WEBHOOK" },
            create: {
              email: recipient,
              organizationId: orgId,
              reason: "BOUNCED",
              source: "RESEND_WEBHOOK",
            },
          });
        }
        if (emailLog) {
          await prisma.emailLog.update({ where: { id: emailLog.id }, data: { status: "BOUNCED" } });
        }
      } else if (type === "email.complained") {
        if (recipient) {
          await prisma.emailSuppression.upsert({
            where: { email_organizationId: { email: recipient, organizationId: null as any } },
            update: { reason: "COMPLAINED", source: "RESEND_WEBHOOK" },
            create: {
              email: recipient,
              organizationId: null,
              reason: "COMPLAINED",
              source: "RESEND_WEBHOOK",
            },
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
    } catch (err: any) {
      console.error("[resend-webhook] handler error:", err);
      return res.status(500).json({ error: err.message });
    }
  }
);

export default router;

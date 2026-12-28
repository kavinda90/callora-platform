/**
 * Email compliance routes — ported from backend/src/routes/email.ts.
 *
 *   GET  /api/email/unsubscribe?t=<jwt>       browser one-click → redirect
 *   POST /api/email/unsubscribe?t=<jwt>       Gmail one-click → 204
 *
 * The JWT is signed with NEXTAUTH_SECRET and carries the unsubscribe payload.
 * No bearer auth — the JWT IS the auth.
 */
import express, { Request, Response } from "express";
import jwt from "jsonwebtoken";
import { prisma, reportError } from "@callora/shared";
import { EMAIL_SEND_ORDER, mayBecome } from "../lib/emailStatus.js";
import { turnOffOptionalEmails } from "../lib/ownEmails.js";
import { upsertSuppression } from "../lib/suppression.js";

const router = express.Router();

const TENANT_ORIGIN = process.env.TENANT_APP_ORIGIN || "http://localhost:3000";

interface UnsubPayload {
  emailLogId?: string;
  orgId?: string | null;
  recipient: string;
  campaignId?: string;
  sendId?: string;
}

/** From one of Callora's own emails (lib/ownEmails.ts). */
interface OwnPayload {
  calloraUser: string;
}

function verifyToken(token: string): UnsubPayload | OwnPayload | null {
  try {
    const secret = process.env.NEXTAUTH_SECRET;
    if (!secret) return null;
    const decoded = jwt.verify(token, secret) as UnsubPayload | OwnPayload;
    if ("calloraUser" in decoded) return typeof decoded.calloraUser === "string" ? decoded : null;
    if (!decoded.recipient) return null;
    return decoded;
  } catch {
    return null;
  }
}

async function applyUnsubscribe(payload: UnsubPayload | OwnPayload): Promise<void> {
  if ("calloraUser" in payload) return turnOffOptionalEmails(payload.calloraUser);
  // Also when the organisation has been deleted, and never over a complaint.
  await upsertSuppression({
    email: payload.recipient,
    organizationId: payload.orgId ?? null,
    reason: "UNSUBSCRIBED",
    source: "ONE_CLICK",
  });
  if (payload.emailLogId) {
    await prisma.emailLog
      .updateMany({
        where: { id: payload.emailLogId, ...mayBecome(EMAIL_SEND_ORDER, "UNSUBSCRIBED") },
        data: { status: "UNSUBSCRIBED" },
      })
      .catch(() => {});
  }
  if (payload.sendId) {
    try {
      const send = await prisma.emailSend.findUnique({ where: { id: payload.sendId } });
      // Counted once, also when the link is opened twice at the same time.
      const { count } = await prisma.emailSend.updateMany({
        where: { id: payload.sendId, unsubscribedAt: null },
        data: { unsubscribedAt: new Date() },
      });
      // Never over a bounce or a complaint (CAL-044).
      await prisma.emailSend.updateMany({
        where: { id: payload.sendId, ...mayBecome(EMAIL_SEND_ORDER, "UNSUBSCRIBED") },
        data: { status: "UNSUBSCRIBED" },
      });
      if (send && count) {
        await prisma.emailCampaign
          .update({
            where: { id: send.campaignId },
            data: { totalUnsubscribed: { increment: 1 } },
          })
          .catch(() => {});
      }
    } catch {
      /* swallow — unsub must always succeed */
    }
  } else if (payload.campaignId) {
    await prisma.emailCampaign
      .update({
        where: { id: payload.campaignId },
        data: { totalUnsubscribed: { increment: 1 } },
      })
      .catch(() => {});
  }
}

router.get("/unsubscribe", async (req: Request, res: Response) => {
  const token = (req.query.t as string | undefined) || "";
  const payload = verifyToken(token);
  if (!payload) {
    return res.redirect(`${TENANT_ORIGIN}/unsubscribe/error`);
  }
  try {
    await applyUnsubscribe(payload);
    const page = "calloraUser" in payload ? "/unsubscribe/callora" : "/unsubscribe/success";
    return res.redirect(TENANT_ORIGIN + page);
  } catch (err) {
    reportError("request", "notification-service", err);
    return res.redirect(`${TENANT_ORIGIN}/unsubscribe/error`);
  }
});

router.post("/unsubscribe", async (req: Request, res: Response) => {
  const token = (req.query.t as string | undefined) || "";
  const payload = verifyToken(token);
  if (!payload) return res.status(400).json({ error: "invalid_token" });
  try {
    await applyUnsubscribe(payload);
    return res.status(204).end();
  } catch (err) {
    reportError("request", "notification-service", err);
    return res.status(500).json({ error: "internal_error" });
  }
});

export default router;

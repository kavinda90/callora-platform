import express, { Request, Response } from "express";
import { z } from "zod";
import { prisma } from "@callora/shared";
import {
  authenticatePlatform,
  PlatformAuthRequest,
} from "../middleware/platformAuth.js";
import { auditBefore } from "../lib/audit.js";
import { ownLinks } from "../lib/emailLinks.js";

const router = express.Router();
router.use(authenticatePlatform);

const NOTIFICATION_SERVICE_URL =
  process.env.NOTIFICATION_SERVICE_URL || "http://notification-service:4008";
const INTERNAL_TOKEN = process.env.INTERNAL_SERVICE_TOKEN;

function internalHeaders(): Record<string, string> {
  const h: Record<string, string> = { "Content-Type": "application/json" };
  if (INTERNAL_TOKEN) h["x-internal-token"] = INTERNAL_TOKEN;
  return h;
}

const querySchema = z.object({
  organizationId: z.string().min(1).optional(),
  recipient: z.string().min(1).optional(),
  status: z.enum(["SENT", "FAILED", "QUOTA_EXCEEDED"]).optional(),
  limit: z.coerce.number().int().min(1).max(500).optional(),
  cursor: z.string().min(1).optional(),
});

/**
 * GET /api/platform/emails
 * Paginated EmailLog reader.
 */
router.get("/", async (req: Request, res: Response) => {
  const parsed = querySchema.safeParse(req.query);
  if (!parsed.success) {
    return res
      .status(400)
      .json({ error: "Invalid query", issues: parsed.error.issues });
  }
  const { organizationId, recipient, status, limit = 50, cursor } = parsed.data;

  const where: Record<string, unknown> = {
    ...(organizationId ? { organizationId } : {}),
    ...(recipient
      ? { recipient: { contains: recipient, mode: "insensitive" } }
      : {}),
    ...(status ? { status } : {}),
  };

  const items = await prisma.emailLog.findMany({
    where,
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: limit + 1,
    ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
  });

  const hasMore = items.length > limit;
  const trimmed = hasMore ? items.slice(0, limit) : items;

  res.json({
    items: trimmed,
    nextCursor: hasMore ? trimmed[trimmed.length - 1].id : null,
  });
});

const sendSchema = z.object({
  template: z.string().min(1).max(64),
  to: z.string().email(),
  data: z.record(z.string(), z.unknown()).optional(),
  organizationId: z.string().min(1).optional(),
});

/**
 * POST /api/platform/emails/send
 *
 * Admin-triggered email send. Proxies to notification-service
 * /internal/send-email and writes an AuditLog row first, whatever the outcome.
 */
router.post("/send", async (req: Request, res: Response) => {
  const parsed = sendSchema.safeParse(req.body);
  if (!parsed.success) {
    return res
      .status(400)
      .json({ error: "Invalid input", issues: parsed.error.issues });
  }
  const platformUser = (req as PlatformAuthRequest).platformUser!;
  const { template, to, data, organizationId } = parsed.data;
  const links = ownLinks(data, process.env.TENANT_APP_ORIGIN || "http://localhost:3000");
  if (!links) return res.status(400).json({ error: "An email may only link to the Callora app" });

  const ended = await auditBefore({
    actorType: "PLATFORM",
    actorId: platformUser.id,
    organizationId: organizationId ?? null,
    action: "EMAIL_SEND",
    target: to,
    metadata: { template, organizationId: organizationId ?? null, links },
  });
  try {
    const r = await fetch(`${NOTIFICATION_SERVICE_URL}/internal/send-email`, {
      method: "POST",
      headers: internalHeaders(),
      body: JSON.stringify({
        template,
        to,
        data: data ?? {},
        organizationId,
        // Admin-initiated sends should fail loudly on quota issues so the
        // operator knows what happened.
        required: true,
      }),
    });
    // 502: it may have been sent, so the row names no outcome (CAL-163).
    await ended({ ...(r.status !== 502 && { ok: r.ok }), upstreamStatus: r.status });
    res.status(r.ok ? 200 : r.status).json(await r.json().catch(() => ({})));
  } catch (err) {
    // It may have been sent: the row stays without an outcome.
    console.error("[platform emails/send] no answer:", (err as Error)?.name);
    res.status(502).json({ error: "No answer from notification-service. The email may have been sent." });
  }
});

export default router;

/**
 * Cold-email pool admin routes — Wave A.
 *
 *   POST   /api/cold-email/admin/domains              register a pool domain (Resend create)
 *   GET    /api/cold-email/admin/domains              list pool with status + warmup
 *   GET    /api/cold-email/admin/domains/:id          single domain (with senders + DNS records)
 *   POST   /api/cold-email/admin/domains/:id/verify   re-trigger DNS verification
 *   PATCH  /api/cold-email/admin/domains/:id          status / cap overrides / cooldown
 *   POST   /api/cold-email/admin/domains/:id/senders  add a sender mailbox under the domain
 *   PATCH  /api/cold-email/admin/senders/:id          status / cap / signature
 *   DELETE /api/cold-email/admin/senders/:id          remove sender (no FK cascade — recipients keep null)
 *
 * Auth: shared admin token via Authorization: Bearer <COLD_EMAIL_ADMIN_TOKEN>
 *       or X-Cold-Email-Admin-Token header.
 *
 * Note on health metrics: Wave A returns the raw counters (sentToday,
 * dailyCapCurrent, reputationScore). The reputation roll-up worker that
 * actually moves the score lives in Wave D.
 */

import express, { type Request, type Response } from "express";
import { z } from "zod";
import { prisma } from "@callora/shared";
import { validateBody } from "../lib/validate.js";
import { requirePlatformAdmin } from "../middleware/platformAdmin.js";
import {
  createResendDomain,
  getResendDomain,
  verifyResendDomain,
  ResendError,
} from "../lib/resendClient.js";

const router = express.Router();
router.use(requirePlatformAdmin);

// ---------------------------------------------------------------------
// Domain registration
// ---------------------------------------------------------------------

const PRIMARY_DOMAIN_DENYLIST = new Set([
  "callora.com",
  "callora.ai",
  "redot.global",
]);

const domainCreateSchema = z.object({
  domain: z
    .string()
    .min(4)
    .max(253)
    .regex(/^(?!-)[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/, "invalid_domain_format"),
  region: z.string().optional(),
  warmupRampPerDay: z.number().int().min(1).max(200).optional(),
  dailyCapTarget: z.number().int().min(20).max(2000).optional(),
});

router.post(
  "/domains",
  validateBody(domainCreateSchema),
  async (req: Request, res: Response) => {
    const body = req.body as z.infer<typeof domainCreateSchema>;
    const lowered = body.domain.trim().toLowerCase();

    if (PRIMARY_DOMAIN_DENYLIST.has(lowered)) {
      return res.status(400).json({
        error: "primary_domain_blocked",
        message:
          "Cold email cannot send from a primary transactional domain. Use a secondary domain (e.g. get-callora.com).",
      });
    }

    const existing = await prisma.coldEmailDomain.findUnique({
      where: { domain: lowered },
    });
    if (existing) {
      return res.status(409).json({ error: "domain_exists", id: existing.id });
    }

    let resendDomain;
    try {
      resendDomain = await createResendDomain({
        name: lowered,
        region: body.region,
      });
    } catch (err) {
      if (err instanceof ResendError) {
        return res.status(502).json({
          error: "resend_create_failed",
          status: err.status,
          body: err.body,
        });
      }
      throw err;
    }

    const created = await prisma.coldEmailDomain.create({
      data: {
        domain: lowered,
        resendDomainId: resendDomain.id,
        region: resendDomain.region ?? body.region ?? null,
        status: "PENDING_DNS",
        warmupRampPerDay: body.warmupRampPerDay ?? 20,
        dailyCapTarget: body.dailyCapTarget ?? 200,
      },
    });

    return res.status(201).json({
      domain: created,
      dnsRecords: resendDomain.records ?? [],
    });
  },
);

// ---------------------------------------------------------------------
// List + read
// ---------------------------------------------------------------------

router.get("/domains", async (_req: Request, res: Response) => {
  const items = await prisma.coldEmailDomain.findMany({
    orderBy: { createdAt: "desc" },
    include: { _count: { select: { senders: true } } },
  });
  res.json({ items });
});

router.get("/domains/:id", async (req: Request, res: Response) => {
  const domain = await prisma.coldEmailDomain.findUnique({
    where: { id: req.params.id },
    include: { senders: true },
  });
  if (!domain) return res.status(404).json({ error: "not_found" });

  let resendRecords: unknown = null;
  if (domain.resendDomainId) {
    try {
      const remote = await getResendDomain(domain.resendDomainId);
      resendRecords = remote.records ?? null;
    } catch (err) {
      // Surface but don't fail — the local row is the source of truth.
      resendRecords = err instanceof ResendError ? { error: err.body } : null;
    }
  }

  res.json({ domain, dnsRecords: resendRecords });
});

// ---------------------------------------------------------------------
// Verification
// ---------------------------------------------------------------------

router.post("/domains/:id/verify", async (req: Request, res: Response) => {
  const domain = await prisma.coldEmailDomain.findUnique({
    where: { id: req.params.id },
  });
  if (!domain) return res.status(404).json({ error: "not_found" });
  if (!domain.resendDomainId) {
    return res.status(409).json({ error: "missing_resend_domain_id" });
  }

  let remote;
  try {
    remote = await verifyResendDomain(domain.resendDomainId);
  } catch (err) {
    if (err instanceof ResendError) {
      return res
        .status(502)
        .json({ error: "resend_verify_failed", status: err.status, body: err.body });
    }
    throw err;
  }

  // Resend reports overall domain status; we infer per-record passes from the
  // returned records[].status when present (otherwise mirror the parent).
  const records = remote.records ?? [];
  const passed = (kind: string) =>
    records.some(
      (r) =>
        r.record?.toLowerCase().includes(kind) &&
        (r.status === "verified" || remote.status === "verified"),
    );

  const spfVerified = passed("spf") || remote.status === "verified";
  const dkimVerified = passed("dkim") || remote.status === "verified";
  const dmarcVerified = passed("dmarc") || remote.status === "verified";

  const fullyVerified = spfVerified && dkimVerified && dmarcVerified;
  const nextStatus =
    fullyVerified && domain.status === "PENDING_DNS"
      ? "WARMING"
      : fullyVerified
        ? domain.status
        : "VERIFYING";

  const updated = await prisma.coldEmailDomain.update({
    where: { id: domain.id },
    data: {
      status: nextStatus,
      spfVerified,
      dkimVerified,
      dmarcVerified,
      lastVerifiedAt: new Date(),
      warmupStartedAt:
        fullyVerified && !domain.warmupStartedAt ? new Date() : domain.warmupStartedAt,
    },
  });

  res.json({
    domain: updated,
    resendStatus: remote.status,
    dnsRecords: records,
  });
});

// ---------------------------------------------------------------------
// Manual overrides (cap, cooldown, status, notes)
// ---------------------------------------------------------------------

const domainPatchSchema = z.object({
  status: z
    .enum([
      "PENDING_DNS",
      "VERIFYING",
      "WARMING",
      "ACTIVE",
      "COOLDOWN",
      "SUSPENDED",
    ])
    .optional(),
  dailyCapCurrent: z.number().int().min(0).max(5000).optional(),
  dailyCapTarget: z.number().int().min(20).max(5000).optional(),
  warmupRampPerDay: z.number().int().min(1).max(200).optional(),
  rotationWeight: z.number().int().min(0).max(100).optional(),
  cooldownUntil: z.string().datetime().nullable().optional(),
  notes: z.string().max(2000).nullable().optional(),
});

router.patch(
  "/domains/:id",
  validateBody(domainPatchSchema),
  async (req: Request, res: Response) => {
    const body = req.body as z.infer<typeof domainPatchSchema>;
    try {
      const updated = await prisma.coldEmailDomain.update({
        where: { id: req.params.id },
        data: {
          ...body,
          cooldownUntil:
            body.cooldownUntil === undefined
              ? undefined
              : body.cooldownUntil === null
                ? null
                : new Date(body.cooldownUntil),
        },
      });
      res.json(updated);
    } catch {
      res.status(404).json({ error: "not_found" });
    }
  },
);

// ---------------------------------------------------------------------
// Senders
// ---------------------------------------------------------------------

const senderCreateSchema = z.object({
  fromEmail: z.string().email().max(320),
  fromName: z.string().min(1).max(120),
  replyToEmail: z.string().email().max(320).nullish(),
  signatureHtml: z.string().max(20000).nullish(),
  dailyCap: z.number().int().min(1).max(500).optional(),
});

router.post(
  "/domains/:id/senders",
  validateBody(senderCreateSchema),
  async (req: Request, res: Response) => {
    const body = req.body as z.infer<typeof senderCreateSchema>;
    const domain = await prisma.coldEmailDomain.findUnique({
      where: { id: req.params.id },
    });
    if (!domain) return res.status(404).json({ error: "domain_not_found" });

    const fromEmailLower = body.fromEmail.trim().toLowerCase();
    if (!fromEmailLower.endsWith(`@${domain.domain}`)) {
      return res.status(400).json({
        error: "from_email_domain_mismatch",
        expectedDomain: domain.domain,
      });
    }

    try {
      const created = await prisma.coldEmailSender.create({
        data: {
          domainId: domain.id,
          fromEmail: fromEmailLower,
          fromName: body.fromName,
          replyToEmail: body.replyToEmail ?? null,
          signatureHtml: body.signatureHtml ?? null,
          dailyCap: body.dailyCap ?? 50,
        },
      });
      res.status(201).json(created);
    } catch (err: unknown) {
      // Unique violation on fromEmail.
      const code = (err as { code?: string }).code;
      if (code === "P2002") {
        return res.status(409).json({ error: "sender_exists" });
      }
      throw err;
    }
  },
);

const senderPatchSchema = z.object({
  fromName: z.string().min(1).max(120).optional(),
  replyToEmail: z.string().email().max(320).nullable().optional(),
  signatureHtml: z.string().max(20000).nullable().optional(),
  status: z.enum(["ACTIVE", "PAUSED"]).optional(),
  dailyCap: z.number().int().min(1).max(500).optional(),
});

router.patch(
  "/senders/:id",
  validateBody(senderPatchSchema),
  async (req: Request, res: Response) => {
    const body = req.body as z.infer<typeof senderPatchSchema>;
    try {
      const updated = await prisma.coldEmailSender.update({
        where: { id: req.params.id },
        data: body,
      });
      res.json(updated);
    } catch {
      res.status(404).json({ error: "not_found" });
    }
  },
);

router.delete("/senders/:id", async (req: Request, res: Response) => {
  try {
    await prisma.coldEmailSender.delete({ where: { id: req.params.id } });
    res.status(204).end();
  } catch {
    res.status(404).json({ error: "not_found" });
  }
});

export default router;

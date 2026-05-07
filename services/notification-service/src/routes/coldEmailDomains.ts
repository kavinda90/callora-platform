/**
 * Tenant-owned cold-email domains — Wave E.
 *
 *   POST   /api/cold-email/domains                  register a tenant domain
 *   GET    /api/cold-email/domains                  list tenant domains
 *   GET    /api/cold-email/domains/:id              detail (with senders + DNS)
 *   POST   /api/cold-email/domains/:id/verify       re-trigger DNS verification
 *   POST   /api/cold-email/domains/:id/senders      add sender mailbox
 *   PATCH  /api/cold-email/senders/:id              edit sender (name/cap/signature)
 *   DELETE /api/cold-email/senders/:id              remove sender
 *
 * All endpoints scope queries to req.user.organizationId — a tenant can only
 * see + modify their own domains. Platform-pool domains (organizationId
 * NULL) live behind the existing admin routes.
 */

import express, { type Request, type Response } from "express";
import { z } from "zod";
import { prisma } from "@callora/shared";
import { authenticate, type AuthRequest } from "../middleware/requireAuth.js";
import { validateBody } from "../lib/validate.js";
import { writeAuditLog } from "../lib/audit.js";
import {
  createResendDomain,
  getResendDomain,
  verifyResendDomain,
  ResendError,
} from "../lib/resendClient.js";

const router = express.Router();
router.use(authenticate);

const PRIMARY_DOMAIN_DENYLIST = new Set([
  "callora.com",
  "callora.ai",
  "redot.global",
]);

// ---------------------------------------------------------------------
// Domains
// ---------------------------------------------------------------------

const domainCreateSchema = z.object({
  domain: z
    .string()
    .min(4)
    .max(253)
    .regex(/^(?!-)[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/, "invalid_domain_format"),
  warmupRampPerDay: z.number().int().min(1).max(200).optional(),
  dailyCapTarget: z.number().int().min(20).max(2000).optional(),
});

router.post(
  "/",
  validateBody(domainCreateSchema),
  async (req: Request, res: Response) => {
    const { organizationId } = (req as AuthRequest).user!;
    const body = req.body as z.infer<typeof domainCreateSchema>;
    const lowered = body.domain.trim().toLowerCase();

    if (PRIMARY_DOMAIN_DENYLIST.has(lowered)) {
      return res.status(400).json({
        error: "primary_domain_blocked",
        message:
          "Cold email cannot send from a Callora primary domain. Use a domain you own.",
      });
    }

    const existing = await prisma.coldEmailDomain.findUnique({
      where: { domain: lowered },
    });
    if (existing) {
      return res.status(409).json({ error: "domain_exists" });
    }

    let resendDomain;
    try {
      resendDomain = await createResendDomain({ name: lowered });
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
        organizationId,
        resendDomainId: resendDomain.id,
        region: resendDomain.region ?? null,
        status: "PENDING_DNS",
        warmupRampPerDay: body.warmupRampPerDay ?? 20,
        dailyCapTarget: body.dailyCapTarget ?? 200,
      },
    });

    await writeAuditLog(req, "COLD_DOMAIN_CREATE", "ColdEmailDomain", created.id, {
      domain: lowered,
    });
    res.status(201).json({
      domain: created,
      dnsRecords: resendDomain.records ?? [],
    });
  },
);

router.get("/", async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;
  const items = await prisma.coldEmailDomain.findMany({
    where: { organizationId },
    orderBy: { createdAt: "desc" },
    include: { _count: { select: { senders: true } } },
  });
  res.json({ items });
});

router.get("/:id", async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;
  const domain = await prisma.coldEmailDomain.findFirst({
    where: { id: req.params.id, organizationId },
    include: { senders: true },
  });
  if (!domain) return res.status(404).json({ error: "not_found" });

  let dnsRecords: unknown = null;
  if (domain.resendDomainId) {
    try {
      const remote = await getResendDomain(domain.resendDomainId);
      dnsRecords = remote.records ?? null;
    } catch (err) {
      dnsRecords = err instanceof ResendError ? { error: err.body } : null;
    }
  }
  res.json({ domain, dnsRecords });
});

router.post("/:id/verify", async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;
  const domain = await prisma.coldEmailDomain.findFirst({
    where: { id: req.params.id, organizationId },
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

  res.json({ domain: updated, resendStatus: remote.status, dnsRecords: records });
});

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
  "/:id/senders",
  validateBody(senderCreateSchema),
  async (req: Request, res: Response) => {
    const { organizationId } = (req as AuthRequest).user!;
    const body = req.body as z.infer<typeof senderCreateSchema>;
    const domain = await prisma.coldEmailDomain.findFirst({
      where: { id: req.params.id, organizationId },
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

// /api/cold-email/senders/:id  (sibling path, same router but separate prefix)
const senderRouter = express.Router();
senderRouter.use(authenticate);

senderRouter.patch(
  "/:id",
  validateBody(senderPatchSchema),
  async (req: Request, res: Response) => {
    const { organizationId } = (req as AuthRequest).user!;
    const body = req.body as z.infer<typeof senderPatchSchema>;
    // Ownership check via the parent domain's organizationId.
    const sender = await prisma.coldEmailSender.findUnique({
      where: { id: req.params.id },
      include: { domain: { select: { organizationId: true } } },
    });
    if (!sender || sender.domain.organizationId !== organizationId) {
      return res.status(404).json({ error: "not_found" });
    }
    const updated = await prisma.coldEmailSender.update({
      where: { id: sender.id },
      data: body,
    });
    res.json(updated);
  },
);

senderRouter.delete("/:id", async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;
  const sender = await prisma.coldEmailSender.findUnique({
    where: { id: req.params.id },
    include: { domain: { select: { organizationId: true } } },
  });
  if (!sender || sender.domain.organizationId !== organizationId) {
    return res.status(404).json({ error: "not_found" });
  }
  await prisma.coldEmailSender.delete({ where: { id: sender.id } });
  res.status(204).end();
});

export { senderRouter };
export default router;

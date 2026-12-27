/**
 * Tenant-owned cold-email domains — Wave E.
 *
 *   POST   /api/cold-email/domains                  register a tenant domain
 *   GET    /api/cold-email/domains                  list tenant domains
 *   GET    /api/cold-email/domains/:id              detail (with senders + DNS)
 *   POST   /api/cold-email/domains/:id/verify       re-trigger DNS verification
 *   DELETE /api/cold-email/domains/:id              delete one that never sent
 *   POST   /api/cold-email/domains/:id/senders      add sender mailbox
 *   PATCH  /api/cold-email/senders/:id              edit sender (name/cap/signature)
 *   DELETE /api/cold-email/senders/:id              remove sender
 *
 * All endpoints scope queries to req.user.organizationId — a tenant can only
 * see + modify their own domains. Platform-pool domains (organizationId
 * NULL) live behind the existing admin routes.
 */

import express, { type NextFunction, type Request, type Response } from "express";
import { z } from "zod";
import { prisma, logger } from "@callora/shared";
import { authenticate, type AuthRequest } from "../middleware/requireAuth.js";
import { orgRateLimit } from "../middleware/orgRateLimit.js";
import { validateBody } from "../lib/validate.js";
import { writeAuditLog } from "../lib/audit.js";
import { verifyNow, verifyOutcome } from "../lib/domainCheck.js";
import { deleteOwnDomain, registrationRefusal, undoRegistration } from "../lib/domainRelease.js";
import { deleteSender, patchOwnSender, SENDER_HELD } from "../lib/senderHold.js";
import { describeVendorError } from "../lib/vendorError.js";
import {
  createResendDomain,
  getResendDomain,
} from "../lib/resendClient.js";

const router = express.Router();
router.use(authenticate);

/** Registering and deleting a domain is for admins, like other settings (CAL-237). */
function adminOnly(req: Request, res: Response, next: NextFunction) {
  if ((req as AuthRequest).user?.role === "ADMIN") return next();
  res.status(403).json({ error: "forbidden", explanation: "Only an admin of your organisation can do this." });
}

// ---------------------------------------------------------------------
// Domains
// ---------------------------------------------------------------------

/** A domain row as a customer may see it: the operator's notes stay with us. */
function forCustomer<T extends { notes?: string | null }>(row: T): Omit<T, "notes"> {
  const { notes: _notes, ...rest } = row;
  return rest;
}

/** Resend's own error text goes nowhere near a response or the log (CAL-126). */
function logResendFailure(what: string, err: unknown, domain: string): void {
  logger.warn({ domain, err: describeVendorError(err) }, `[cold-domains] ${what} failed`);
}

const domainCreateSchema = z.object({
  domain: z
    .string()
    .min(4)
    .max(253)
    .regex(/^(?!-)[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/, "invalid_domain_format"),
  warmupRampPerDay: z.number().int().min(1).max(200).optional(),
  dailyCapTarget: z.number().int().min(20).max(2000).optional(),
});

// Every customer shares our Resend request limit (CAL-126 review).
const TOO_MANY = "You've done this several times in a row. Please try again in a minute.";
const createLimiter = orgRateLimit({ name: "cold-domain-create", points: 5, duration: 60, message: TOO_MANY });
const verifyLimiter = orgRateLimit({ name: "cold-domain-verify", points: 5, duration: 60, message: TOO_MANY });
const detailLimiter = orgRateLimit({ name: "cold-domain-detail", points: 30, duration: 60, message: TOO_MANY });

router.post(
  "/",
  adminOnly,
  createLimiter,
  validateBody(domainCreateSchema),
  async (req: Request, res: Response) => {
    const { organizationId } = (req as AuthRequest).user!;
    const body = req.body as z.infer<typeof domainCreateSchema>;
    const lowered = body.domain.trim().toLowerCase();

    const refusal = await registrationRefusal(lowered, organizationId);
    if (refusal) return res.status(refusal.error === "primary_domain_blocked" ? 400 : 409).json(refusal);

    let resendDomain;
    try {
      resendDomain = await createResendDomain({ name: lowered });
    } catch (err) {
      logResendFailure("register", err, lowered);
      return res.status(502).json({
        error: "resend_create_failed",
        message: "We couldn't register this domain. Please try again in a few minutes.",
        explanation: "We couldn't register this domain. Please try again in a few minutes.",
      });
    }

    let created;
    try {
      created = await prisma.coldEmailDomain.create({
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
    } catch (err) {
      await undoRegistration(resendDomain.id);
      if ((err as { code?: string })?.code !== "P2002") {
        logger.error({ err: (err as Error)?.name }, "[cold-domains] registered domain not stored");
        return res.status(500).json({ error: "internal_error" });
      }
      return res.status(409).json({ error: "domain_exists", explanation: "This domain is already registered." });
    }

    await writeAuditLog(req, "COLD_DOMAIN_CREATE", "ColdEmailDomain", created.id, {
      domain: lowered,
    });
    res.status(201).json({
      domain: forCustomer(created),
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
  res.json({ items: items.map(forCustomer) });
});

router.get("/:id", detailLimiter, async (req: Request, res: Response) => {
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
      logResendFailure("read", err, domain.domain);
    }
  }
  res.json({ domain: forCustomer(domain), dnsRecords });
});

router.delete("/:id", adminOnly, verifyLimiter, async (req: Request, res: Response) => {
  const { organizationId, userId } = (req as AuthRequest).user!;
  const own = await prisma.coldEmailDomain.findFirst({ where: { id: req.params.id, organizationId }, select: { id: true } });
  if (!own) return res.status(404).json({ error: "not_found" });
  let refusal;
  try {
    refusal = await deleteOwnDomain(own.id, organizationId, userId);
  } catch (err) {
    logResendFailure("delete", err, own.id);
    return res.status(502).json({
      error: "domain_delete_failed",
      explanation: "We couldn't delete this domain. Please try again in a few minutes.",
    });
  }
  if (refusal) return res.status(refusal.error === "not_found" ? 404 : 409).json(refusal);
  res.status(204).end();
});

router.post("/:id/verify", verifyLimiter, async (req: Request, res: Response) => {
  const { organizationId, userId } = (req as AuthRequest).user!;
  try {
    const domain = await prisma.coldEmailDomain.findFirst({
      where: { id: req.params.id, organizationId },
    });
    if (!domain) return res.status(404).json({ error: "not_found" });
    const { resendDomainId } = domain;
    if (!resendDomainId) {
      return res.status(409).json({ error: "missing_resend_domain_id" });
    }

    const checked = await verifyNow({ ...domain, resendDomainId }, "customer", userId);
    if (!checked) {
      return res.status(502).json({
        error: "resend_verify_failed",
        message: "We couldn't check this domain. Please try again in a few minutes.",
      });
    }
    // Read again: the status may have changed while Resend was answering.
    const updated = await prisma.coldEmailDomain.findFirst({
      where: { id: domain.id, organizationId },
    });
    if (!updated) return res.status(404).json({ error: "not_found" });

    res.json({
      domain: forCustomer(updated),
      outcome: verifyOutcome(updated, checked.gone),
      dnsRecords: checked.dnsRecords,
    });
  } catch (err) {
    logger.error({ domainId: req.params.id, err: (err as Error)?.name }, "[cold-domains] verify failed");
    res.status(500).json({ error: "internal_error" });
  }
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
    const sender = await prisma.coldEmailSender.findFirst({
      where: { id: req.params.id, domain: { organizationId } },
    });
    if (!sender) return res.status(404).json({ error: "not_found" });
    const updated = await patchOwnSender(sender.id, body);
    if (!updated) return res.status(409).json(SENDER_HELD);
    res.json(updated);
  },
);

senderRouter.delete("/:id", async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;
  const sender = await prisma.coldEmailSender.findFirst({
    where: { id: req.params.id, domain: { organizationId } },
  });
  if (!sender) return res.status(404).json({ error: "not_found" });
  const refusal = await deleteSender(sender.id, "customer");
  if (refusal) return res.status(409).json(refusal);
  res.status(204).end();
});

export { senderRouter };
export default router;

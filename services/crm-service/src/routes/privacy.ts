/**
 * GDPR data export + delete — ported from backend/src/routes/privacy.ts.
 *
 *   GET    /api/privacy/status   Name, and whether a deletion is unfinished. ADMIN only.
 *   GET    /api/privacy/export   GDPR Article 15 (Right of access). ADMIN only.
 *   DELETE /api/privacy/delete   GDPR Article 17 (Right to erasure). ADMIN only.
 *
 * Lives in crm-service because every entity touched is tenant-owned data and
 * crm-service already holds the tenant CRUD ownership boundary. Deletion is in
 * `services/orgDeletion.ts`; billing-service cancels the subscription. The
 * export still reads invoices from Stripe through `lib/stripe.ts`.
 *
 * These routes stay open to an ADMIN while a deletion is unfinished.
 */
import express, { Request, Response } from "express";
import { z } from "zod";
import { prisma } from "@callora/shared";
import { authenticatePrivacy, requireRole, AuthRequest } from "../middleware/requireAuth.js";
import { writeAuditLog } from "../lib/audit.js";
import { ensureStripe } from "../lib/stripe.js";
import { deleteOrganization, DeletionError, DeletionStep } from "../services/orgDeletion.js";

const router = express.Router();
router.use(authenticatePrivacy);

// Cap any one entity in the export to avoid runaway memory/payload size for
// very large orgs. If hit, the entity file's metadata records `_truncated:true`.
const EXPORT_ENTITY_CAP = 100_000;
const TRANSCRIPT_CAP = 5_000;

function clip<T extends { id: string }>(rows: T[]): { rows: T[]; truncated: boolean } {
  if (rows.length > EXPORT_ENTITY_CAP) {
    return { rows: rows.slice(0, EXPORT_ENTITY_CAP), truncated: true };
  }
  return { rows, truncated: false };
}

function entity<T extends { id: string }>(name: string, rows: T[]) {
  const { rows: capped, truncated } = clip(rows);
  return {
    _entity: name,
    _count: capped.length,
    _truncated: truncated,
    items: capped,
  };
}

/** Name and code only: a message can carry query values, names or numbers. */
function errorForLog(err: unknown): { name?: unknown; code?: unknown } {
  const { name, code } = (err ?? {}) as { name?: unknown; code?: unknown };
  return { name, code };
}

// =====================================================================
// GET /api/privacy/status — works after a failed deletion, when the rest of the
// app answers 402 and the data page still needs the organisation's name.
// =====================================================================
router.get("/status", requireRole("ADMIN"), async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;
  try {
    const organization = await prisma.organization.findUnique({
      where: { id: organizationId },
      select: { name: true, gdprDeletedAt: true },
    });
    if (!organization) return res.status(404).json({ error: "Organization not found" });
    res.json({
      name: organization.name,
      deletionRequestedAt: organization.gdprDeletedAt?.toISOString() ?? null,
    });
  } catch (err) {
    console.error("[crm] privacy status failed:", errorForLog(err));
    res.status(500).json({ error: "Could not read the organisation" });
  }
});

// =====================================================================
// GET /api/privacy/export — GDPR Article 15 (Right of access)
// =====================================================================
router.get(
  "/export",
  requireRole("ADMIN"),
  async (req: Request, res: Response) => {
    const { organizationId, userId } = (req as AuthRequest).user!;

    try {
      // `_includeDeleted: true` so soft-deleted rows are still exported — the
      // user has a right to data we kept around.
      const includeAll = { _includeDeleted: true } as any;

      const [
        organization,
        users,
        contacts,
        leads,
        deals,
        tasks,
        notes,
        campaigns,
        callLogs,
        subscription,
        usage,
        emailLogs,
        blacklist,
      ] = await Promise.all([
        prisma.organization.findUnique({ where: { id: organizationId } }),
        prisma.user.findMany({
          where: { organizationId },
          select: {
            id: true,
            email: true,
            name: true,
            role: true,
            emailVerified: true,
            createdAt: true,
            updatedAt: true,
          },
          take: EXPORT_ENTITY_CAP + 1,
        }),
        prisma.contact.findMany({
          where: { organizationId },
          take: EXPORT_ENTITY_CAP + 1,
          ...includeAll,
        }),
        prisma.lead.findMany({
          where: { organizationId },
          take: EXPORT_ENTITY_CAP + 1,
          ...includeAll,
        }),
        prisma.deal.findMany({
          where: { organizationId },
          take: EXPORT_ENTITY_CAP + 1,
          ...includeAll,
        }),
        prisma.task.findMany({
          where: { organizationId },
          take: EXPORT_ENTITY_CAP + 1,
          ...includeAll,
        }),
        prisma.note.findMany({
          where: { organizationId },
          take: EXPORT_ENTITY_CAP + 1,
          ...includeAll,
        }),
        prisma.campaign.findMany({
          where: { organizationId },
          take: EXPORT_ENTITY_CAP + 1,
          ...includeAll,
        }),
        prisma.callLog.findMany({
          where: { lead: { organizationId } },
          take: EXPORT_ENTITY_CAP + 1,
          ...includeAll,
        }),
        prisma.subscription.findUnique({ where: { organizationId } }),
        prisma.usageRecord.findMany({ where: { organizationId } }),
        prisma.emailLog.findMany({
          where: { organizationId },
          take: EXPORT_ENTITY_CAP + 1,
        }),
        prisma.blacklist.findMany({
          where: { organizationId },
          take: EXPORT_ENTITY_CAP + 1,
          ...includeAll,
        }),
      ]);

      // Redact CallLog transcripts to TRANSCRIPT_CAP characters.
      const redactedCallLogs = callLogs.map((c: any) => ({
        ...c,
        transcript:
          typeof c.transcript === "string" && c.transcript.length > TRANSCRIPT_CAP
            ? c.transcript.slice(0, TRANSCRIPT_CAP) + "…[truncated]"
            : c.transcript,
      }));

      // Best-effort Stripe invoice fetch. Failures shouldn't kill the export.
      let billingHistory: any[] = [];
      let billingHistoryError: string | null = null;
      if (subscription?.stripeCustomerId) {
        try {
          const stripe = ensureStripe();
          const invoices = await stripe.invoices.list({
            customer: subscription.stripeCustomerId,
            limit: 100,
          });
          billingHistory = invoices.data.map((inv) => ({
            id: inv.id,
            amount_paid: inv.amount_paid,
            amount_due: inv.amount_due,
            currency: inv.currency,
            status: inv.status,
            created: inv.created,
            hosted_invoice_url: inv.hosted_invoice_url,
            invoice_pdf: inv.invoice_pdf,
          }));
        } catch {
          // Stripe's own text can quote part of the platform key (CAL-073).
          billingHistoryError = "stripe-fetch-failed";
        }
      }

      const bundle = {
        exportedAt: new Date().toISOString(),
        exportedBy: userId,
        organization,
        subscription,
        billingHistory: {
          _entity: "billingHistory",
          _count: billingHistory.length,
          _error: billingHistoryError,
          items: billingHistory,
        },
        users: entity("users", users),
        contacts: entity("contacts", contacts),
        leads: entity("leads", leads),
        deals: entity("deals", deals),
        tasks: entity("tasks", tasks),
        notes: entity("notes", notes),
        campaigns: entity("campaigns", campaigns),
        callLogs: entity("callLogs", redactedCallLogs),
        emailLogs: entity("emailLogs", emailLogs),
        blacklist: entity("blacklist", blacklist),
        usage,
      };

      await writeAuditLog(req, "GDPR_EXPORT", "Organization", organizationId, {
        exportedEntities: Object.keys(bundle),
      });

      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.setHeader(
        "Content-Disposition",
        `attachment; filename="callora-export-${organizationId}-${stamp}.json"`
      );
      res.json(bundle);
    } catch (err: any) {
      // eslint-disable-next-line no-console
      console.error("[crm] GDPR export failed:", err);
      res.status(500).json({ error: "GDPR export failed" });
    }
  }
);

// =====================================================================
// DELETE /api/privacy/delete — GDPR Article 17 (Right to erasure)
// =====================================================================
const deleteSchema = z.object({
  confirmation: z.literal("DELETE_MY_ORG"),
  reason: z.string().max(500).optional(),
});

const DELETION_FAILURES: Record<DeletionStep, { status: number; error: string; message: string }> = {
  mark: {
    status: 500,
    error: "GDPR_DELETE_NOT_STARTED",
    message: "Deletion could not be started. No data has been erased. Please try again.",
  },
  cancel: {
    status: 502,
    error: "STRIPE_CANCEL_FAILED",
    message:
      "Sending has stopped, but deletion is not finished: the subscription could not be cancelled. " +
      "No data has been erased. Please try again or contact support.",
  },
  erase: {
    status: 500,
    error: "GDPR_DELETE_UNFINISHED",
    message:
      "Sending has stopped and the subscription is cancelled, but deletion is not finished. " +
      "Please try again or contact support.",
  },
};

router.delete(
  "/delete",
  requireRole("ADMIN"),
  async (req: Request, res: Response) => {
    const user = (req as AuthRequest).user!;
    const { organizationId, userId } = user;

    // A platform operator signed in as the customer carries their ADMIN role.
    // Only the customer may delete their organisation.
    if ("impersonatedBy" in user) {
      return res.status(403).json({
        error: "IMPERSONATION_NOT_ALLOWED",
        message: "Deletion can't be requested while signed in as this customer.",
      });
    }

    const parsed = deleteSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return res.status(400).json({
        error: "GDPR_DELETE_CONFIRMATION_REQUIRED",
        message:
          'POST { "confirmation": "DELETE_MY_ORG", "reason"?: "..." } to proceed.',
        issues: parsed.error.issues,
      });
    }

    try {
      const { gdprDeletedAt, anonymisationHash } = await deleteOrganization({
        organizationId,
        userId,
        reason: parsed.data.reason ?? null,
      });
      console.warn(
        `[crm] GDPR data deletion completed org=${organizationId} by=${userId} hash=${anonymisationHash}`
      );
      res.json({
        success: true,
        gdprDeletedAt: gdprDeletedAt.toISOString(),
        anonymisationHash,
      });
    } catch (err) {
      const step: DeletionStep = err instanceof DeletionError ? err.step : "erase";
      console.error("[crm] GDPR deletion failed:", {
        organizationId,
        step,
        ...errorForLog(err instanceof DeletionError ? err.reason : err),
      });
      const { status, error, message } = DELETION_FAILURES[step];
      res.status(status).json({ error, message });
    }
  }
);

export default router;

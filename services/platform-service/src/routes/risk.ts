import express, { Request, Response } from "express";
import { z } from "zod";
import { prisma } from "@callora/shared";
import {
  authenticatePlatform,
  PlatformAuthRequest,
} from "../middleware/platformAuth.js";
import { writeAudit } from "../lib/audit.js";
import { changeOrgStatus, refusal } from "../lib/orgStatus.js";

const router = express.Router();
router.use(authenticatePlatform);

// GET /api/platform/risk/anomalies
// Lists recent auto-suspend events from AuditLog.
router.get("/anomalies", async (_req: Request, res: Response) => {
  const logs = await prisma.auditLog.findMany({
    where: { action: "auto_suspend_anomaly" },
    orderBy: { createdAt: "desc" },
    take: 100,
  });

  // Hydrate with current org status so the admin UI knows whether each
  // anomaly has already been resolved.
  const orgIds = Array.from(
    new Set(
      logs
        .map((l: { organizationId: string | null }) => l.organizationId)
        .filter((x: string | null): x is string => !!x)
    )
  );
  const orgs = orgIds.length
    ? await prisma.organization.findMany({
        where: { id: { in: orgIds } },
        select: { id: true, name: true, status: true },
      })
    : [];
  const orgById = new Map(
    orgs.map((o: { id: string; name: string; status: string }) => [o.id, o])
  );

  res.json(
    logs.map((l: any) => ({
      id: l.id,
      organizationId: l.organizationId,
      organization: l.organizationId ? orgById.get(l.organizationId) ?? null : null,
      createdAt: l.createdAt,
      metadata: l.metadata,
    }))
  );
});

// POST /api/platform/risk/unsuspend/:orgId
// Lifts a suspension. Without a `status`, the subscription decides: a customer who
// cancelled or stopped paying meanwhile doesn't get free access (CAL-142).
const RESTORABLE = ["TRIAL", "ACTIVE", "PAST_DUE"] as const;
type Restorable = (typeof RESTORABLE)[number];

const unsuspendSchema = z
  .object({ status: z.enum(RESTORABLE).optional(), confirm: z.boolean().optional() })
  .optional();

router.post("/unsuspend/:orgId", async (req: Request, res: Response) => {
  const parsed = unsuspendSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Invalid input" });

  const orgId = req.params.orgId;
  const lastSuspend = await prisma.auditLog.findFirst({
    where: { organizationId: orgId, action: "auto_suspend_anomaly" },
    orderBy: { createdAt: "desc" },
  });
  const stored = (lastSuspend?.metadata as Record<string, unknown> | null)?.previousStatus;
  const before = RESTORABLE.find((s): s is Restorable => s === stored) ?? null;

  const change = await changeOrgStatus(orgId, {
    to: parsed.data?.status,
    before,
    confirm: parsed.data?.confirm,
    onlyIfSuspended: true,
  });
  if (change.ok !== true) {
    const { status, body } = refusal(change);
    return res.status(status).json(body);
  }

  const actor = (req as PlatformAuthRequest).platformUser!;
  await writeAudit({
    actorType: "PLATFORM",
    actorId: actor.id,
    organizationId: orgId,
    action: "manual_unsuspend_anomaly",
    target: orgId,
    metadata: {
      restoredTo: change.to,
      subscriptionStatus: change.subscriptionStatus,
      confirmed: parsed.data?.confirm === true,
    },
  });

  res.json(await prisma.organization.findUnique({ where: { id: orgId } }));
});

export default router;

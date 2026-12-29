import express, { Request, Response } from "express";
import { z } from "zod";
import { prisma } from "@callora/shared";
import {
  authenticatePlatform,
  PlatformAuthRequest,
} from "../middleware/platformAuth.js";
import { writeAuditOrThrow } from "../lib/audit.js";
import { changeOrgStatus, refusal } from "../lib/orgStatus.js";

const router = express.Router();

router.use(authenticatePlatform);

router.get("/", async (_req: Request, res: Response) => {
  const orgs = await prisma.organization.findMany({
    include: {
      subscription: { include: { plan: true } },
      _count: { select: { users: { where: { deletedAt: null } }, campaigns: true, leads: true } },
    },
    orderBy: { createdAt: "desc" },
  });
  res.json(orgs);
});

router.get("/:id", async (req: Request, res: Response) => {
  const org = await prisma.organization.findUnique({
    where: { id: req.params.id },
    include: {
      subscription: { include: { plan: true } },
      users: {
        // A relation isn't filtered by itself: leave out who was removed.
        where: { deletedAt: null },
        select: { id: true, email: true, name: true, role: true, createdAt: true },
      },
      usage: { orderBy: { periodStart: "desc" }, take: 12 },
      _count: { select: { campaigns: true, leads: true, contacts: true } },
    },
  });
  if (!org) return res.status(404).json({ error: "Organization not found" });
  res.json(org);
});

const statusSchema = z.object({
  status: z.enum(["TRIAL", "ACTIVE", "PAST_DUE", "SUSPENDED", "CANCELED"]),
  reason: z.string().optional(),
  // Open the app although the subscription is overdue or cancelled (CAL-142).
  confirm: z.boolean().optional(),
  // How long the trial goes on from now (CAL-076).
  trialDays: z.number().int().min(1).max(30).optional(),
}).refine((v) => v.trialDays === undefined || v.status === "TRIAL");

router.patch("/:id/status", async (req: Request, res: Response) => {
  const parsed = statusSchema.safeParse(req.body);
  if (!parsed.success)
    return res.status(400).json({ error: "Invalid status" });

  const { status, reason, confirm, trialDays } = parsed.data;
  const actor = (req as PlatformAuthRequest).platformUser!;
  const change = await changeOrgStatus(req.params.id, {
    to: status,
    confirm,
    trialDays,
    audit: ({ from, to, subscriptionStatus }) => ({
      actorType: "PLATFORM",
      actorId: actor.id,
      organizationId: req.params.id,
      action: "org.status.change",
      target: req.params.id,
      metadata: { from, to, reason, subscriptionStatus, confirmed: confirm === true, trialDays },
    }),
  });
  if (change.ok !== true) {
    const { status: code, body } = refusal(change);
    return res.status(code).json(body);
  }

  res.json(await prisma.organization.findUnique({ where: { id: req.params.id } }));
});

const planChangeSchema = z.object({
  planId: z.string().min(1),
});

router.patch("/:id/plan", async (req: Request, res: Response) => {
  const parsed = planChangeSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Invalid input" });

  const plan = await prisma.plan.findUnique({ where: { id: parsed.data.planId } });
  if (!plan) return res.status(404).json({ error: "Plan not found" });

  const actor = (req as PlatformAuthRequest).platformUser!;
  const sub = await prisma.$transaction(async (tx: Pick<typeof prisma, "subscription" | "auditLog">) => {
    const row = await tx.subscription.upsert({
      where: { organizationId: req.params.id },
      update: { planId: plan.id },
      create: {
        organizationId: req.params.id,
        planId: plan.id,
        status: "ACTIVE",
      },
      include: { plan: true },
    });
    await writeAuditOrThrow(tx, {
      actorType: "PLATFORM",
      actorId: actor.id,
      organizationId: req.params.id,
      action: "org.plan.change",
      target: req.params.id,
      metadata: { planTier: plan.tier },
    });
    return row;
  });

  res.json(sub);
});

router.get("/:id/audit", async (req: Request, res: Response) => {
  const logs = await prisma.auditLog.findMany({
    where: { organizationId: req.params.id },
    orderBy: { createdAt: "desc" },
    take: 200,
  });
  res.json(logs);
});

export default router;

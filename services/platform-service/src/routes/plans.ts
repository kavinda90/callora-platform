import express, { Request, Response } from "express";
import { z } from "zod";
import { prisma } from "@callora/shared";
import {
  authenticatePlatform,
  requireSuperAdmin,
  type PlatformAuthRequest,
} from "../middleware/platformAuth.js";
import { writeAuditOrThrow } from "../lib/audit.js";

const router = express.Router();

router.use(authenticatePlatform);

router.get("/", async (_req, res) => {
  const plans = await prisma.plan.findMany({ orderBy: { priceCents: "asc" } });
  res.json(plans);
});

const limit = z.number().int().min(0).max(2_000_000_000).nullable().optional();

const upsertSchema = z.object({
  tier: z.enum(["FREE", "STARTER", "PRO", "ENTERPRISE"]),
  name: z.string().min(1),
  stripePriceId: z.string().min(1),
  monthlyCallQuota: z.number().int().min(0),
  monthlyLeadQuota: z.number().int().min(0),
  seatLimit: z.number().int().min(1),
  priceCents: z.number().int().min(0),
  // Null: no limit. Left out: as it was (CAL-261).
  maxPlacesPerMonth: limit,
  maxGeminiTokensPerMonth: limit,
  maxEmailsPerMonth: limit,
// A misspelt limit must not look saved.
}).strict();

router.put("/:tier", requireSuperAdmin, async (req: Request, res: Response) => {
  const parsed = upsertSchema.safeParse({ ...req.body, tier: req.params.tier });
  if (!parsed.success)
    return res.status(400).json({ error: parsed.error.flatten() });

  const actorId = (req as PlatformAuthRequest).platformUser!.id;
  const { tier } = parsed.data;
  const plan = await prisma.$transaction(async (tx: Pick<typeof prisma, "plan" | "auditLog">) => {
    const before = await tx.plan.findUnique({ where: { tier } });
    const row = await tx.plan.upsert({ where: { tier }, update: parsed.data, create: parsed.data });
    await writeAuditOrThrow(tx, {
      actorType: "PLATFORM",
      actorId,
      action: "plan_updated",
      target: tier,
      metadata: { before, after: parsed.data },
    });
    return row;
  });
  res.json(plan);
});

export default router;

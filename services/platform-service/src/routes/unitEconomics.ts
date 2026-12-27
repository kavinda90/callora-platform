/**
 * Wave O3 — Operator-only unit-economics + concurrency admin.
 *
 * Behind the platform login; any platform user, as for spend caps. Two surfaces:
 *
 *   GET  /api/platform/unit-economics            recent margin per org
 *   GET  /api/platform/unit-economics/totals     org-totals + worst-loss
 *   GET  /api/platform/concurrency               per-tenant slot caps + throttles
 *   PATCH /api/platform/concurrency/:orgId       update caps / clear throttle
 */

import express, { type Request, type Response } from "express";
import { z } from "zod";
import { prisma } from "@callora/shared";
import { authenticatePlatform, type PlatformAuthRequest } from "../middleware/platformAuth.js";
import { writeAuditOrThrow } from "../lib/audit.js";

const router = express.Router();
router.use(authenticatePlatform);

router.get("/unit-economics", async (req: Request, res: Response) => {
  const days = Math.max(1, Math.min(Number(req.query.days ?? 7), 60));
  const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
  const items = await prisma.tenantMarginSnapshot.findMany({
    where: { dayUtc: { gte: since } },
    orderBy: [{ dayUtc: "desc" }, { grossMarginCents: "asc" }],
    take: 500,
  });
  res.json({ items });
});

router.get("/unit-economics/totals", async (req: Request, res: Response) => {
  const days = Math.max(1, Math.min(Number(req.query.days ?? 30), 90));
  const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
  const rows = await prisma.$queryRaw<Array<{
    organizationId: string;
    revenue: bigint;
    cost: bigint;
    margin: bigint;
    calls: bigint;
    qualified: bigint;
  }>>`SELECT "organizationId",
            SUM("revenueCents")::bigint AS revenue,
            SUM("vapiCostCents" + "geminiCostCents" + "numberRentalCents" + "emailCostCents")::bigint AS cost,
            SUM("grossMarginCents")::bigint AS margin,
            SUM("callsTotal")::bigint AS calls,
            SUM("qualifiedTotal")::bigint AS qualified
       FROM "TenantMarginSnapshot"
      WHERE "dayUtc" >= ${since}
      GROUP BY "organizationId"
      ORDER BY margin ASC
      LIMIT 200`;
  // Hydrate org names.
  type Row = typeof rows[number];
  const orgIds = rows.map((r: Row) => r.organizationId);
  const orgs = await prisma.organization.findMany({
    where: { id: { in: orgIds } },
    select: { id: true, name: true, status: true },
  });
  type Org = typeof orgs[number];
  const byId = new Map<string, Org>(orgs.map((o: Org) => [o.id, o] as [string, Org]));
  res.json({
    items: rows.map((r: Row) => ({
      organizationId: r.organizationId,
      orgName: byId.get(r.organizationId)?.name ?? "(deleted)",
      orgStatus: byId.get(r.organizationId)?.status ?? null,
      revenueCents: Number(r.revenue),
      costCents: Number(r.cost),
      grossMarginCents: Number(r.margin),
      callsTotal: Number(r.calls),
      qualifiedTotal: Number(r.qualified),
    })),
  });
});

router.get("/concurrency", async (_req: Request, res: Response) => {
  const items = await prisma.tenantConcurrency.findMany({
    orderBy: { updatedAt: "desc" },
    take: 200,
  });
  type Item = typeof items[number];
  const orgIds = items.map((i: Item) => i.organizationId);
  const orgs = await prisma.organization.findMany({
    where: { id: { in: orgIds } },
    select: { id: true, name: true },
  });
  type Org = typeof orgs[number];
  const byId = new Map<string, string>(orgs.map((o: Org) => [o.id, o.name] as [string, string]));
  res.json({
    items: items.map((i: Item) => ({
      ...i,
      orgName: byId.get(i.organizationId) ?? "(deleted)",
    })),
  });
});

const patchSchema = z.object({
  callConcurrency: z.number().int().min(1).max(50).optional(),
  emailConcurrency: z.number().int().min(1).max(200).optional(),
  clearThrottle: z.boolean().optional(),
}).refine((d) => d.callConcurrency !== undefined || d.emailConcurrency !== undefined || d.clearThrottle, {
  message: "Nothing to change",
});

router.patch("/concurrency/:orgId", async (req: Request, res: Response) => {
  const parsed = patchSchema.safeParse(req.body ?? {});
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });
  const data: Record<string, unknown> = {};
  if (parsed.data.callConcurrency !== undefined) data.callConcurrency = parsed.data.callConcurrency;
  if (parsed.data.emailConcurrency !== undefined) data.emailConcurrency = parsed.data.emailConcurrency;
  if (parsed.data.clearThrottle) {
    data.throttledUntil = null;
    data.throttledReason = null;
  }
  const organizationId = req.params.orgId;
  const org = await prisma.organization.findUnique({ where: { id: organizationId }, select: { id: true } });
  if (!org) return res.status(404).json({ error: "Organization not found" });

  const actorId = (req as PlatformAuthRequest).platformUser!.id;
  const r = await prisma.$transaction(async (tx: Pick<typeof prisma, "tenantConcurrency" | "auditLog">) => {
    const before = await tx.tenantConcurrency.findUnique({
      where: { organizationId },
      select: { callConcurrency: true, emailConcurrency: true, throttledUntil: true, throttledReason: true },
    });
    const row = await tx.tenantConcurrency.upsert({
      where: { organizationId },
      create: {
        organizationId,
        callConcurrency: parsed.data.callConcurrency ?? 2,
        emailConcurrency: parsed.data.emailConcurrency ?? 5,
      },
      update: data,
    });
    await writeAuditOrThrow(tx, {
      actorType: "PLATFORM",
      actorId,
      organizationId,
      action: "concurrency_updated",
      target: organizationId,
      metadata: { before, after: parsed.data },
    });
    return row;
  });
  res.json({ ok: true, row: r });
});

export default router;

/**
 * Wave F7 + F8 — analytics read endpoints.
 *
 *   GET /api/analytics-pro/cost              recent cost rollup rows
 *   GET /api/analytics-pro/cost/daily        per-day totals (last 30d)
 *   GET /api/analytics-pro/scorecards        recent scorecards (filter by flagged)
 *   GET /api/analytics-pro/scorecards/:id    one scorecard with the call summary
 *   GET /api/analytics-pro/funnel            cohort funnel cells (filter by week + dimension)
 */

import express, { type Request, type Response } from "express";
import { prisma } from "@callora/shared";
import { authenticate, AuthRequest } from "../middleware/requireAuth.js";

const router = express.Router();
router.use(authenticate);

router.get("/cost", async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;
  const since = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
  const items = await prisma.campaignCostRollup.findMany({
    where: { organizationId, dayUtc: { gte: since } },
    orderBy: [{ dayUtc: "desc" }, { vapiCostCents: "desc" }],
    take: 200,
  });
  res.json({ items });
});

router.get("/cost/daily", async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;
  const since = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
  const rows = await prisma.$queryRawUnsafe<Array<{
    day: Date; calls: bigint; vapi: bigint; tokens: bigint; qualified: bigint; booked: bigint;
  }>>(
    `SELECT "dayUtc" AS day,
            SUM("callsTotal")::bigint     AS calls,
            SUM("vapiCostCents")::bigint  AS vapi,
            SUM("geminiTokensIn" + "geminiTokensOut")::bigint AS tokens,
            SUM("callsQualified")::bigint AS qualified,
            SUM("callsBooked")::bigint    AS booked
     FROM "CampaignCostRollup"
     WHERE "organizationId" = $1 AND "dayUtc" >= $2
     GROUP BY "dayUtc"
     ORDER BY "dayUtc" DESC`,
    organizationId, since,
  );
  res.json({
    items: rows.map((r: typeof rows[number]) => ({
      day: r.day,
      calls: Number(r.calls),
      vapiCents: Number(r.vapi),
      tokens: Number(r.tokens),
      qualified: Number(r.qualified),
      booked: Number(r.booked),
    })),
  });
});

router.get("/scorecards", async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;
  const flagged = req.query.flagged === "1";
  const items = await prisma.callScorecard.findMany({
    where: { organizationId, ...(flagged ? { flaggedForReview: true } : {}) },
    orderBy: { scoredAt: "desc" },
    take: 100,
  });
  res.json({ items });
});

router.get("/scorecards/:id", async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;
  const sc = await prisma.callScorecard.findFirst({
    where: { id: req.params.id, organizationId },
  });
  if (!sc) return res.status(404).json({ error: "not_found" });
  const call = await prisma.callLog.findUnique({
    where: { id: sc.callLogId },
    select: { status: true, duration: true, summary: true, transcript: true, createdAt: true, lead: { select: { businessName: true } } },
  });
  res.json({ scorecard: sc, call });
});

router.get("/funnel", async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;
  const weekStart = req.query.weekStart ? new Date(String(req.query.weekStart)) : null;
  const items = await prisma.cohortFunnelSnapshot.findMany({
    where: { organizationId, ...(weekStart ? { weekStartUtc: weekStart } : {}) },
    orderBy: [{ weekStartUtc: "desc" }, { booked: "desc" }],
    take: 200,
  });
  res.json({ items });
});

export default router;

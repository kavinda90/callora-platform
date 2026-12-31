/**
 * Wave F5 — Coaching digest tenant routes.
 *
 *   GET  /api/coaching/digests           list recent digests for the org
 *   GET  /api/coaching/digests/:id       full digest + insights
 *   POST /api/coaching/generate          on-demand regen for current week
 *                                        (admin/manager — for previewing
 *                                        before the Monday cron fires)
 *
 * Per-user filtering: a non-admin user only sees their own digests; admins
 * see everyone's and the org-wide one (CAL-318).
 */

import express, { type Request, type Response } from "express";
import { z } from "zod";
import { prisma, refusalAnswer } from "@callora/shared";
import { authenticate, AuthRequest } from "../middleware/requireAuth.js";
import { generateDigest } from "../services/coachingAnalyzer.js";

const router = express.Router();
router.use(authenticate);

router.get("/digests", async (req: Request, res: Response) => {
  const { organizationId, userId, role } = (req as AuthRequest).user!;
  // The team's report is for admins only (CAL-318).
  const where = role === "ADMIN" ? { organizationId } : { organizationId, userId };
  const items = await prisma.coachingDigest.findMany({
    where,
    select: {
      id: true, userId: true, weekStartUtc: true, status: true,
      callsTotal: true, callsConnected: true, callsQualified: true, callsBooked: true,
      orgQualifiedRate: true, topQuartileRate: true,
      headline: true, generatedAt: true, emailedAt: true,
    },
    orderBy: [{ weekStartUtc: "desc" }, { userId: "asc" }],
    take: 50,
  });
  res.json({ items });
});

router.get("/digests/:id", async (req: Request, res: Response) => {
  const { organizationId, userId, role } = (req as AuthRequest).user!;
  const digest = await prisma.coachingDigest.findFirst({
    where: { id: req.params.id, organizationId },
    include: { insights: { orderBy: { rank: "asc" } } },
  });
  if (!digest) return res.status(404).json({ error: "not_found" });
  if (role !== "ADMIN" && digest.userId !== userId) {
    return res.status(403).json({ error: "forbidden" });
  }
  res.json({ digest });
});

const genSchema = z.object({
  userId: z.string().nullish(),
  weekStartUtc: z.string().datetime().optional(),
});

router.post("/generate", async (req: Request, res: Response) => {
  const { organizationId, role, userId: callerUserId } = (req as AuthRequest).user!;
  const parsed = genSchema.safeParse(req.body ?? {});
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });
  const { userId, weekStartUtc } = parsed.data;
  const targetUserId = role === "ADMIN" ? userId ?? null : callerUserId;
  if (targetUserId && targetUserId !== callerUserId) {
    const member = await prisma.user.findFirst({
      where: { id: targetUserId, organizationId },
      select: { id: true },
    });
    if (!member) return res.status(404).json({ error: "not_found" });
  }
  // Without a week, the last one. Always a Monday 00:00 UTC, so one digest a week.
  const day = weekStartUtc ? new Date(weekStartUtc) : new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
  const weekStart = new Date(Date.UTC(
    day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate() - ((day.getUTCDay() + 6) % 7),
  ));
  if (weekStart.getTime() > Date.now()) return res.status(400).json({ error: "week_in_future" });

  try {
    res.json(await generateDigest({ organizationId, userId: targetUserId, weekStart }));
  } catch (err) {
    const refusal = refusalAnswer(err);
    if (!refusal) throw err;
    res.status(refusal.status).json({ error: refusal.error, explanation: refusal.explanation });
  }
});

export default router;

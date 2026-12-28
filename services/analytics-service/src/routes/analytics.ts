import express, { Request, Response } from "express";
import { prisma, serverError } from "@callora/shared";
import { authenticate, AuthRequest } from "../middleware/requireAuth.js";

const router = express.Router();

router.use(authenticate);

router.get("/", async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;

  try {
    const now = new Date();
    const thirtyDaysAgo = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);

    // 1. Call volume over time (daily, last 30 days)
    const callVolume = await prisma.$queryRaw<{ date: Date; count: number }[]>`
      SELECT
        DATE_TRUNC('day', cl."createdAt") AS date,
        COUNT(*)::int AS count
      FROM "CallLog" cl
      JOIN "Lead" l ON l.id = cl."leadId"
      WHERE l."organizationId" = ${organizationId}
        AND cl."createdAt" >= ${thirtyDaysAgo}
      GROUP BY DATE_TRUNC('day', cl."createdAt")
      ORDER BY date ASC
    `;

    // 2. Call outcome distribution
    const outcomeGroups = await prisma.callLog.groupBy({
      by: ["status"],
      where: { lead: { organizationId } },
      _count: { status: true },
    });
    const outcomeDistribution = outcomeGroups.map((g: { status: string; _count: { status: number } }) => ({
      status: g.status,
      count: g._count.status,
    }));

    // 3. Lead conversion funnel
    const [totalLeads, calledLeads, qualifiedLeads] = await Promise.all([
      prisma.lead.count({ where: { organizationId } }),
      prisma.lead.count({ where: { organizationId, status: { not: "NEW" } } }),
      prisma.lead.count({ where: { organizationId, status: "QUALIFIED" } }),
    ]);

    // 4. Campaign performance
    const campaignsRaw = await prisma.campaign.findMany({
      where: { organizationId },
      select: {
        id: true,
        name: true,
        status: true,
        leads: {
          // An old wrong link can put another organisation's lead into a campaign (CAL-120).
          where: { organizationId },
          select: {
            status: true,
            calls: {
              select: { duration: true },
            },
          },
        },
      },
    });

    const campaigns = campaignsRaw.map((c: typeof campaignsRaw[number]) => {
      const allCalls = c.leads.flatMap((l: typeof c.leads[number]) => l.calls);
      const totalCalls = allCalls.length;
      const qualifiedLeadCount = c.leads.filter(
        (l: typeof c.leads[number]) => l.status === "QUALIFIED"
      ).length;
      const totalLeadCount = c.leads.length;
      const conversionRate =
        totalLeadCount > 0
          ? Math.round((qualifiedLeadCount / totalLeadCount) * 100 * 10) / 10
          : 0;
      const avgDuration =
        totalCalls > 0
          ? Math.round(
              allCalls.reduce((sum: number, c: { duration: number }) => sum + c.duration, 0) / totalCalls
            )
          : 0;

      return {
        id: c.id,
        name: c.name,
        status: c.status,
        totalCalls,
        qualifiedLeads: qualifiedLeadCount,
        totalLeads: totalLeadCount,
        conversionRate,
        avgDuration,
      };
    });

    const { _avg } = await prisma.callLog.aggregate({
      where: { lead: { organizationId } },
      _avg: { duration: true },
    });

    res.json({
      callVolume: callVolume.map((r: { date: Date; count: bigint }) => ({
        date: r.date.toISOString().split("T")[0],
        count: r.count,
      })),
      outcomeDistribution,
      funnel: {
        total: totalLeads,
        called: calledLeads,
        qualified: qualifiedLeads,
      },
      campaigns,
      avgCallDuration: Math.round(_avg.duration ?? 0),
    });
  } catch (error) {
    serverError(res, error);
  }
});

export default router;

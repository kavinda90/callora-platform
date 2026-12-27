/**
 * Wave F7 — Daily cost-rollup worker.
 *
 * Aggregates yesterday's CallLog rows into CampaignCostRollup keyed on
 * (org, dayUtc, campaignId, promptVariantId, areaCode). Heatmaps + the
 * cost dashboard read straight from this table without ad-hoc sums.
 *
 * Idempotent — upserts on the unique tuple. Re-running the same day
 * produces identical numbers.
 */

import { Job } from "bullmq";
import { prisma, logger } from "@callora/shared";

interface AggRow {
  campaignId: string | null;
  promptVariantId: string | null;
  areaCode: string | null;
  callsTotal: bigint;
  callsConnected: bigint;
  callsQualified: bigint;
  callsBooked: bigint;
  vapiCostCents: bigint;
  geminiTokensIn: bigint;
  geminiTokensOut: bigint;
}

function midnightUtc(d: Date): Date {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
}

export async function costRollupWorker(_job: Job): Promise<{ days: number; rows: number }> {
  const today = midnightUtc(new Date());
  const yesterday = new Date(today.getTime() - 24 * 60 * 60 * 1000);

  // Per-org aggregation. We do this in two SQL passes per day to keep
  // each query simple + indexable.
  const orgs = await prisma.organization.findMany({
    where: { status: { in: ["TRIAL", "ACTIVE"] } },
    select: { id: true },
  });
  let totalRows = 0;
  for (const org of orgs) {
    try {
      const rows = await prisma.$queryRaw<AggRow[]>`SELECT
           c."campaignId" AS "campaignId",
           c."promptVariantId" AS "promptVariantId",
           c."outboundAreaCode" AS "areaCode",
           COUNT(*)::bigint AS "callsTotal",
           SUM(CASE WHEN c.status = 'COMPLETED' AND c.duration > 30 THEN 1 ELSE 0 END)::bigint AS "callsConnected",
           SUM(CASE WHEN l.status = 'QUALIFIED' THEN 1 ELSE 0 END)::bigint AS "callsQualified",
           SUM(CASE WHEN d.stage = 'WON' THEN 1 ELSE 0 END)::bigint AS "callsBooked",
           COALESCE(SUM(c."vapiCostCents"), 0)::bigint AS "vapiCostCents",
           COALESCE(SUM(c."geminiTokensIn"), 0)::bigint AS "geminiTokensIn",
           COALESCE(SUM(c."geminiTokensOut"), 0)::bigint AS "geminiTokensOut"
         FROM "CallLog" c
         JOIN "Lead" l ON l.id = c."leadId"
         LEFT JOIN "Contact" co ON co.id = l."contactId" AND co."organizationId" = l."organizationId"
         LEFT JOIN LATERAL (
           SELECT stage FROM "Deal" WHERE "contactId" = co.id AND "organizationId" = l."organizationId" ORDER BY "updatedAt" DESC LIMIT 1
         ) d ON TRUE
         WHERE l."organizationId" = ${org.id}
           AND c."createdAt" >= ${yesterday}
           AND c."createdAt" <  ${today}
         GROUP BY c."campaignId", c."promptVariantId", c."outboundAreaCode"`;

      for (const r of rows) {
        await prisma.campaignCostRollup.upsert({
          where: {
            organizationId_dayUtc_campaignId_promptVariantId_areaCode: {
              organizationId: org.id,
              dayUtc: yesterday,
              campaignId: r.campaignId,
              promptVariantId: r.promptVariantId,
              areaCode: r.areaCode,
            },
          },
          create: {
            organizationId: org.id,
            dayUtc: yesterday,
            campaignId: r.campaignId,
            promptVariantId: r.promptVariantId,
            areaCode: r.areaCode,
            callsTotal: Number(r.callsTotal),
            callsConnected: Number(r.callsConnected),
            callsQualified: Number(r.callsQualified),
            callsBooked: Number(r.callsBooked),
            vapiCostCents: Number(r.vapiCostCents),
            geminiTokensIn: Number(r.geminiTokensIn),
            geminiTokensOut: Number(r.geminiTokensOut),
          },
          update: {
            callsTotal: Number(r.callsTotal),
            callsConnected: Number(r.callsConnected),
            callsQualified: Number(r.callsQualified),
            callsBooked: Number(r.callsBooked),
            vapiCostCents: Number(r.vapiCostCents),
            geminiTokensIn: Number(r.geminiTokensIn),
            geminiTokensOut: Number(r.geminiTokensOut),
          },
        });
        totalRows++;
      }
    } catch (err) {
      logger.warn(
        { err: (err as Error).message, orgId: org.id },
        "[costRollup] org rollup failed",
      );
    }
  }
  return { days: 1, rows: totalRows };
}

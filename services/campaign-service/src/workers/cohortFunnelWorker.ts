/**
 * Wave F8 — Weekly cohort-funnel snapshot worker.
 *
 * For each org, aggregate the prior week's leads + calls + deals
 * along the (industry, areaCode, hourBucket, promptVariantId)
 * dimensions and store one CohortFunnelSnapshot row per cell.
 *
 * Idempotent — upserts on (org, weekStartUtc, cohortKey).
 */

import { Job } from "bullmq";
import crypto from "crypto";
import { prisma, logger, describeVendorError } from "@callora/shared";

interface FunnelRow {
  industry: string | null;
  areaCode: string | null;
  hourBucket: number | null;
  promptVariantId: string | null;
  leadsTotal: bigint;
  dialed: bigint;
  connected: bigint;
  qualified: bigint;
  booked: bigint;
  won: bigint;
}

function lastMondayUtc(): Date {
  const now = new Date();
  const dow = ((now.getUTCDay() + 6) % 7) + 1;
  const monThis = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - (dow - 1)));
  return new Date(monThis.getTime() - 7 * 24 * 60 * 60 * 1000);
}

function cohortKey(parts: { industry: string | null; areaCode: string | null; hourBucket: number | null; promptVariantId: string | null }): string {
  const s = `${parts.industry ?? ""}|${parts.areaCode ?? ""}|${parts.hourBucket ?? ""}|${parts.promptVariantId ?? ""}`;
  return crypto.createHash("sha1").update(s).digest("hex").slice(0, 16);
}

export async function cohortFunnelWorker(_job: Job): Promise<{ orgs: number; cells: number }> {
  const weekStart = lastMondayUtc();
  const weekEnd = new Date(weekStart.getTime() + 7 * 24 * 60 * 60 * 1000);
  const orgs = await prisma.organization.findMany({
    where: { status: { in: ["TRIAL", "ACTIVE"] } },
    select: { id: true },
  });
  let cells = 0;
  for (const org of orgs) {
    try {
      const rows = await prisma.$queryRaw<FunnelRow[]>`SELECT
           l.industry           AS industry,
           c."outboundAreaCode" AS "areaCode",
           EXTRACT(HOUR FROM c."createdAt")::int AS "hourBucket",
           c."promptVariantId"  AS "promptVariantId",
           COUNT(DISTINCT l.id)::bigint AS "leadsTotal",
           COUNT(c.id)::bigint AS "dialed",
           SUM(CASE WHEN c.status = 'COMPLETED' AND c.duration > 30 THEN 1 ELSE 0 END)::bigint AS "connected",
           SUM(CASE WHEN l.status = 'QUALIFIED' THEN 1 ELSE 0 END)::bigint AS "qualified",
           COUNT(*) FILTER (WHERE c."vapiCallId" IN (
             SELECT "bookedByCallId" FROM "CalendarBooking"
             WHERE "organizationId" = ${org.id} AND "bookedByCallId" IS NOT NULL AND status <> 'CANCELED'
           ))::bigint AS "booked",
           SUM(CASE WHEN d.stage = 'WON' THEN 1 ELSE 0 END)::bigint AS "won"
         FROM "CallLog" c
         JOIN "Lead" l ON l.id = c."leadId"
         LEFT JOIN "Contact" co ON co.id = l."contactId" AND co."organizationId" = l."organizationId"
         LEFT JOIN LATERAL (
           SELECT stage FROM "Deal" WHERE "contactId" = co.id AND "organizationId" = l."organizationId" ORDER BY "updatedAt" DESC LIMIT 1
         ) d ON TRUE
         WHERE l."organizationId" = ${org.id}
           AND c."createdAt" >= ${weekStart}
           AND c."createdAt" <  ${weekEnd}
         GROUP BY l.industry, c."outboundAreaCode", EXTRACT(HOUR FROM c."createdAt"), c."promptVariantId"`;
      for (const r of rows) {
        const key = cohortKey({
          industry: r.industry,
          areaCode: r.areaCode,
          hourBucket: r.hourBucket,
          promptVariantId: r.promptVariantId,
        });
        await prisma.cohortFunnelSnapshot.upsert({
          where: { organizationId_weekStartUtc_cohortKey: { organizationId: org.id, weekStartUtc: weekStart, cohortKey: key } },
          create: {
            organizationId: org.id, weekStartUtc: weekStart, cohortKey: key,
            industry: r.industry, areaCode: r.areaCode,
            hourBucket: r.hourBucket, promptVariantId: r.promptVariantId,
            leadsTotal: Number(r.leadsTotal),
            dialed: Number(r.dialed),
            connected: Number(r.connected),
            qualified: Number(r.qualified),
            booked: Number(r.booked),
            won: Number(r.won),
          },
          update: {
            leadsTotal: Number(r.leadsTotal),
            dialed: Number(r.dialed),
            connected: Number(r.connected),
            qualified: Number(r.qualified),
            booked: Number(r.booked),
            won: Number(r.won),
          },
        });
        cells++;
      }
    } catch (err) {
      logger.warn({ err: describeVendorError(err), orgId: org.id }, "[cohortFunnel] org rollup failed");
    }
  }
  return { orgs: orgs.length, cells };
}

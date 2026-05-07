/**
 * Wave O3 — Per-tenant gross-margin daily snapshot.
 *
 * Aggregates yesterday's revenue + cost per org into TenantMarginSnapshot.
 * Revenue source: Subscription base price (prorated daily) + metered
 * usage components recorded in CallLog/CostRollup. Cost source:
 * vapiCostCents + estimated Gemini cost (input + output token rates) +
 * number rental (org's monthly cost / 30) + estimated email send cost.
 *
 * Idempotent: upserts on (organizationId, dayUtc).
 *
 * The point: lets the platform operator see WHICH tenants are unprofitable
 * before the surprise on the monthly Stripe payout statement.
 */

import { Job } from "bullmq";
import { prisma, logger } from "@callora/shared";

// Cost rates — tweak via env when vendor pricing changes.
const GEMINI_IN_PER_M = Number(process.env.GEMINI_INPUT_PER_M_TOKENS_USD || 0.075);
const GEMINI_OUT_PER_M = Number(process.env.GEMINI_OUTPUT_PER_M_TOKENS_USD || 0.30);
const EMAIL_SEND_CENTS = Number(process.env.EMAIL_SEND_COST_CENTS || 1);
// PAYG sell price the tenant is billed for one qualified call. Used as
// the per-call revenue proxy when no Subscription row exists.
const PAYG_PER_CALL_CENTS = Number(process.env.PAYG_PER_CALL_CENTS || 12);

interface AggRow {
  callsTotal: bigint;
  callsQualified: bigint;
  vapiCents: bigint;
  geminiTokensIn: bigint;
  geminiTokensOut: bigint;
  emails: bigint;
}

function midnightUtc(d: Date): Date {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
}

export async function tenantMarginWorker(_job: Job): Promise<{ days: number; rows: number }> {
  const today = midnightUtc(new Date());
  const yesterday = new Date(today.getTime() - 24 * 60 * 60 * 1000);

  const orgs = await prisma.organization.findMany({
    where: { status: { in: ["TRIAL", "ACTIVE", "PAST_DUE"] } },
    select: {
      id: true,
      subscription: { select: { plan: { select: { priceCents: true } } } },
      vapiNumber: { select: { monthlyCostCents: true } },
    },
  });

  let rows = 0;
  for (const org of orgs) {
    try {
      const aggArr = await prisma.$queryRawUnsafe<AggRow[]>(
        `SELECT
           COUNT(c.id)::bigint AS "callsTotal",
           SUM(CASE WHEN l.status = 'QUALIFIED' THEN 1 ELSE 0 END)::bigint AS "callsQualified",
           COALESCE(SUM(c."vapiCostCents"), 0)::bigint AS "vapiCents",
           COALESCE(SUM(c."geminiTokensIn"), 0)::bigint AS "geminiTokensIn",
           COALESCE(SUM(c."geminiTokensOut"), 0)::bigint AS "geminiTokensOut",
           0::bigint AS "emails"
         FROM "CallLog" c
         JOIN "Lead" l ON l.id = c."leadId"
         WHERE l."organizationId" = $1
           AND c."createdAt" >= $2
           AND c."createdAt" <  $3`,
        org.id, yesterday, today,
      );
      const a = aggArr[0] ?? { callsTotal: 0n, callsQualified: 0n, vapiCents: 0n, geminiTokensIn: 0n, geminiTokensOut: 0n, emails: 0n };

      // Email volume from ColdSend rows.
      const emails = await prisma.coldSend.count({
        where: { organizationId: org.id, sentAt: { gte: yesterday, lt: today } },
      });

      // Cost components.
      const vapiCostCents = Number(a.vapiCents);
      const geminiCostCents = Math.round(
        (Number(a.geminiTokensIn) / 1_000_000) * GEMINI_IN_PER_M * 100 +
        (Number(a.geminiTokensOut) / 1_000_000) * GEMINI_OUT_PER_M * 100,
      );
      const emailCostCents = emails * EMAIL_SEND_CENTS;
      const numberRentalCents = Math.round((org.vapiNumber?.monthlyCostCents ?? 0) / 30);

      // Revenue proxy. If the org has a subscription plan, take the
      // daily slice of the plan price; otherwise PAYG per-qualified.
      const subDaily = org.subscription?.plan?.priceCents
        ? Math.round(org.subscription.plan.priceCents / 30)
        : 0;
      const paygRevenue = Number(a.callsQualified) * PAYG_PER_CALL_CENTS;
      const revenueCents = subDaily + paygRevenue;

      const grossMarginCents = revenueCents - vapiCostCents - geminiCostCents - numberRentalCents - emailCostCents;

      await prisma.tenantMarginSnapshot.upsert({
        where: { organizationId_dayUtc: { organizationId: org.id, dayUtc: yesterday } },
        create: {
          organizationId: org.id,
          dayUtc: yesterday,
          revenueCents,
          vapiCostCents,
          geminiCostCents,
          numberRentalCents,
          emailCostCents,
          grossMarginCents,
          callsTotal: Number(a.callsTotal),
          emailsTotal: emails,
          qualifiedTotal: Number(a.callsQualified),
        },
        update: {
          revenueCents,
          vapiCostCents,
          geminiCostCents,
          numberRentalCents,
          emailCostCents,
          grossMarginCents,
          callsTotal: Number(a.callsTotal),
          emailsTotal: emails,
          qualifiedTotal: Number(a.callsQualified),
        },
      });
      rows++;
    } catch (err) {
      logger.warn({ err: (err as Error).message, orgId: org.id }, "[tenantMargin] org rollup failed");
    }
  }
  return { days: 1, rows };
}

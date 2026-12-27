import { Job } from "bullmq";
import { prisma, reportError } from "@callora/shared";
import { ALREADY_REPORTED, reportUsage, type MeterName } from "../services/stripe.js";
import { redisConnection } from "../lib/queue.js";

/**
 * Hourly: sends each organisation's new usage to Stripe as metered usage.
 *
 * Redis holds, for each organisation, meter and usage period, the total sent so
 * far (CAL-110). When in doubt we bill too little, never twice:
 *   - Redis was emptied: counting starts again at the present totals.
 *   - A report got through but its total wasn't saved, or Redis went back to an
 *     older copy: the idempotency key is made of the total the report starts
 *     from, so Stripe refuses the second one (it remembers keys for a day).
 */

/** Gone together with the totals when Redis loses its data. */
const STARTED_KEY = "billing:usage:started";
/** Longer than a period and the one after it. */
const KEEP_S = 70 * 24 * 60 * 60;

const totalKey = (orgId: string, meter: MeterName, period: string) =>
  `billing:usage:reported:${orgId}:${meter}:${period}`;

const saveTotal = (key: string, total: number) => redisConnection.set(key, String(total), "EX", KEEP_S);

function hourBucketUtc(d: Date): string {
  return d.toISOString().slice(0, 13);
}

type UsageRow = { organizationId: string; periodStart: Date; vapiSpendCents: number; leadsScraped: number };
type Outcome = "reported" | "skipped" | "failed";

async function reportNew(
  orgId: string,
  meter: MeterName,
  periodStart: Date,
  total: number,
  isPast: boolean
): Promise<Outcome> {
  const period = periodStart.toISOString();
  const key = totalKey(orgId, meter, period);
  const saved = await redisConnection.get(key);
  // Of the past month only the rest is sent, never a month that wasn't billed.
  if (saved === null && isPast) return "skipped";
  const from = Number(saved ?? "0");
  if (total <= from) return "skipped";

  const result = await reportUsage(orgId, meter, total - from, `${period}:${from}`);
  if (!result.ok && result.reason !== ALREADY_REPORTED) return "failed";
  await saveTotal(key, total);
  return result.ok ? "reported" : "skipped";
}

/** 1 an hour for each organisation with a number: the hour is in the key. */
async function reportRental(orgId: string, bucket: string): Promise<Outcome> {
  return (await reportUsage(orgId, "number_rental", 1, bucket)).ok ? "reported" : "failed";
}

export async function usageReporterWorker(_job: Job) {
  const now = new Date();
  const bucket = hourBucketUtc(now);
  // The same local months as `currentPeriod` in shared/src/quota.
  const thisMonth = new Date(now.getFullYear(), now.getMonth(), 1);
  const lastMonth = new Date(now.getFullYear(), now.getMonth() - 1, 1);
  // Last month too: its last usage comes after its last report.
  const records: UsageRow[] = await prisma.usageRecord.findMany({
    where: { periodStart: { gte: lastMonth } },
    select: { organizationId: true, periodStart: true, vapiSpendCents: true, leadsScraped: true },
  });
  const usage = records.flatMap((r) => {
    const row = { orgId: r.organizationId, periodStart: r.periodStart };
    return [
      // TODO: minutes, once they are recorded (CAL-132). Until then cents spent.
      { ...row, meter: "call_minutes" as MeterName, total: r.vapiSpendCents },
      { ...row, meter: "leads_qualified" as MeterName, total: r.leadsScraped },
    ];
  });

  const count: Record<Outcome, number> = { reported: 0, skipped: 0, failed: 0 };
  let firstError: unknown;
  // One organisation's error must not stop the ones after it (CAL-116).
  const attempt = async (report: () => Promise<Outcome>) => {
    try {
      count[await report()]++;
    } catch (err) {
      count.failed++;
      firstError ??= err;
    }
  };

  if (await redisConnection.get(STARTED_KEY)) {
    for (const { orgId, meter, periodStart, total } of usage) {
      await attempt(() => reportNew(orgId, meter, periodStart, total, periodStart < thisMonth));
    }
  } else {
    // What was sent before is unknown.
    for (const { orgId, meter, periodStart, total } of usage) {
      await saveTotal(totalKey(orgId, meter, periodStart.toISOString()), total);
    }
    await redisConnection.set(STARTED_KEY, now.toISOString());
    console.warn("[usageReporter] no saved totals: counting starts at the present ones");
  }

  const numbers = await prisma.organization.findMany({
    where: { vapiPhoneNumberId: { not: null } },
    select: { id: true },
  });
  for (const { id } of numbers) {
    await attempt(() => reportRental(id, bucket));
  }

  if (firstError) reportError("job", "billing-service", firstError);
  console.log(
    `[usageReporter] bucket=${bucket} reported=${count.reported} skipped=${count.skipped} failed=${count.failed} records=${records.length} numbers=${numbers.length}`
  );
  return { bucket, ...count };
}

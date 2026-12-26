/**
 * Best-time-to-call predictor — Wave F1.
 *
 * Looks at the last 90 days of CallLog rows for the requesting org. Buckets
 * answered calls by (ISO weekday, hour of recipient local time) and returns
 * the bucket with the highest pickup rate.
 *
 * "Answered" = `status='COMPLETED' AND duration > 30`. Anything below 30s
 * is almost always voicemail or instant hang-up.
 *
 * Falls back to (Tue, 10am) if there's no data — empirically the strongest
 * cold-call window across most B2B verticals.
 *
 * Per-(org, industry, state) bucket keys keep the model relevant to the
 * tenant's audience without needing a real ML pipeline.
 */

import { prisma } from "@callora/shared";

const LOOKBACK_DAYS = 90;
const MIN_SAMPLES_FOR_LEARNED_BEST = 8;

const DEFAULT_HOUR = 10;
const DEFAULT_DOW = 2; // Tue ISO weekday

export interface BestTime {
  hour: number; // 0..23 local
  dow: number;  // 1..7 ISO weekday (Mon=1)
  samples: number;
  source: "learned" | "default";
}

interface Bucket {
  total: number;
  answered: number;
  hour: number;
  dow: number;
}

function bucketKey(dow: number, hour: number): string {
  return `${dow}:${hour}`;
}

/**
 * Predict the best call time for a lead given its (organizationId,
 * industry, state). Cohort granularity falls back from
 *   (org, industry, state) → (org, industry) → (org) → default
 * so that small tenants still get a reasonable signal.
 */
export async function predictBestTime(args: {
  organizationId: string;
  industry?: string | null;
  state?: string | null;
}): Promise<BestTime> {
  const since = new Date(Date.now() - LOOKBACK_DAYS * 24 * 60 * 60 * 1000);

  // Pull all eligible call logs in one query, filter cohort in memory.
  // On larger tenants we'd push this into SQL with a histogram; for now the
  // org-level slice fits comfortably.
  const calls = await prisma.callLog.findMany({
    where: {
      createdAt: { gte: since },
      duration: { gt: 0 },
      lead: { organizationId: args.organizationId },
    },
    select: {
      duration: true,
      status: true,
      createdAt: true,
      lead: { select: { industry: true, state: true } },
    },
    take: 5000,
  });

  if (!calls.length) {
    return { hour: DEFAULT_HOUR, dow: DEFAULT_DOW, samples: 0, source: "default" };
  }

  const cohorts: Array<(c: (typeof calls)[number]) => boolean> = [
    (c) =>
      (!args.industry || c.lead?.industry === args.industry) &&
      (!args.state || c.lead?.state === args.state),
    (c) => !args.industry || c.lead?.industry === args.industry,
    () => true,
  ];

  for (const filter of cohorts) {
    const buckets = new Map<string, Bucket>();
    let total = 0;
    for (const c of calls) {
      if (!filter(c)) continue;
      total++;
      const d = c.createdAt;
      const isoDow = ((d.getUTCDay() + 6) % 7) + 1; // Mon=1..Sun=7
      const hour = d.getUTCHours();
      const k = bucketKey(isoDow, hour);
      const b = buckets.get(k) ?? { total: 0, answered: 0, hour, dow: isoDow };
      b.total++;
      if (c.status === "COMPLETED" && c.duration > 30) b.answered++;
      buckets.set(k, b);
    }

    if (total < MIN_SAMPLES_FOR_LEARNED_BEST) continue;

    let bestRate = 0;
    let best: Bucket | null = null;
    for (const b of buckets.values()) {
      if (b.total < 3) continue; // require minimum bucket support
      const rate = b.answered / b.total;
      if (rate > bestRate) {
        bestRate = rate;
        best = b;
      }
    }
    if (best) {
      return {
        hour: best.hour,
        dow: best.dow,
        samples: best.total,
        source: "learned",
      };
    }
  }

  return { hour: DEFAULT_HOUR, dow: DEFAULT_DOW, samples: 0, source: "default" };
}

/**
 * Convert (hour, dow) in the lead's local TZ into a Date >= `from` that
 * lands inside that bucket. Used by campaignWorker when deferring an
 * out-of-window dial.
 */
export function nextBucketDate(
  from: Date,
  bucket: { hour: number; dow: number },
  timezone: string,
): Date {
  // Crude implementation — step forward day-by-day until weekday matches,
  // then anchor hour. Good enough for daily-resolution scheduling.
  const cursor = new Date(from);
  for (let i = 0; i < 14; i++) {
    const localDow = isoWeekdayInTz(cursor, timezone);
    if (localDow === bucket.dow) {
      const localHour = hourInTz(cursor, timezone);
      // Compute ms delta to advance to the target hour locally.
      const deltaHrs = (bucket.hour - localHour + 24) % 24;
      cursor.setUTCHours(cursor.getUTCHours() + deltaHrs);
      // Floor to top of the hour.
      cursor.setUTCMinutes(0, 0, 0);
      if (cursor > from) return cursor;
    }
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  return cursor;
}

function isoWeekdayInTz(d: Date, tz: string): number {
  const fmt = new Intl.DateTimeFormat("en-US", { timeZone: tz, weekday: "short" });
  const map: Record<string, number> = {
    Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7,
  };
  return map[fmt.format(d)] ?? 1;
}

function hourInTz(d: Date, tz: string): number {
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    hour: "2-digit",
    hourCycle: "h23",
  });
  const parts = fmt.formatToParts(d);
  const h = parts.find((p) => p.type === "hour")?.value ?? "10";
  return parseInt(h, 10);
}

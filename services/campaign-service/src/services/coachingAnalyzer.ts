/**
 * Wave F5 — Per-(org, user) weekly coaching digest analyzer.
 *
 * Pipeline (per user-week):
 *   1. Roll up CallLog stats (total / connected / qualified / booked /
 *      avg duration) for leads owned by `userId` between weekStart and
 *      weekStart + 7d.
 *   2. Compute org-wide qualified rate + 75th-percentile rep rate as
 *      benchmarks.
 *   3. Sample up to 8 transcripts spanning the rep's wins + losses,
 *      hand them to Gemini with a coaching prompt, parse 3–5 structured
 *      insights (`STRENGTH | WEAKNESS | ACTION_ITEM | COMPARISON`).
 *   4. Persist CoachingDigest + CoachingInsight rows. Email send is the
 *      worker's job (it calls notification-service after this returns).
 *
 * Skips reps with < MIN_CALLS_FOR_DIGEST in the window — coaching from
 * 3 calls is noise, not signal.
 */

import { GoogleGenerativeAI, type GenerativeModel } from "@google/generative-ai";
import {
  prisma,
  getSecret,
  logger,
  reserveGemini,
  geminiTokens,
  type GeminiBudget,
} from "@callora/shared";
import { describeVendorError } from "../lib/vendorError.js";

const MIN_CALLS_FOR_DIGEST = Number(process.env.COACHING_MIN_CALLS || 10);
const TRANSCRIPT_SAMPLE_SIZE = 8;
const TRANSCRIPT_CHAR_CAP = 2500;

// Built per call: getSecret caches the key for 60 seconds, so a rotation takes effect (CAL-073).
async function getModel(): Promise<GenerativeModel> {
  const key = await getSecret("GEMINI_API_KEY", "campaign-service");
  return new GoogleGenerativeAI(key).getGenerativeModel({
    model: "gemini-2.5-flash-lite",
    generationConfig: { responseMimeType: "application/json" },
  });
}

interface RepStats {
  callsTotal: number;
  callsConnected: number;
  callsQualified: number;
  callsBooked: number;
  avgDurationSec: number;
}

async function rollupRepStats(
  organizationId: string,
  userId: string | null,
  weekStart: Date,
): Promise<RepStats> {
  const weekEnd = new Date(weekStart.getTime() + 7 * 24 * 60 * 60 * 1000);
  const where = {
    createdAt: { gte: weekStart, lt: weekEnd },
    lead: {
      organizationId,
      ...(userId ? { assignedToId: userId } : {}),
    },
  } as const;

  const calls = await prisma.callLog.findMany({
    where,
    select: { status: true, duration: true, lead: { select: { status: true, contact: { select: { deals: { orderBy: { updatedAt: "desc" }, take: 1, select: { stage: true } } } } } } },
  });

  let connected = 0;
  let qualified = 0;
  let booked = 0;
  let durSum = 0;
  for (const c of calls) {
    if (c.status === "COMPLETED" && c.duration > 30) connected++;
    if (c.lead?.status === "QUALIFIED") qualified++;
    const stage = c.lead?.contact?.deals?.[0]?.stage;
    if (stage === "WON" || stage === "QUALIFIED" || stage === "PROPOSAL" || stage === "NEGOTIATION") booked++;
    durSum += c.duration ?? 0;
  }
  return {
    callsTotal: calls.length,
    callsConnected: connected,
    callsQualified: qualified,
    callsBooked: booked,
    avgDurationSec: calls.length ? Math.round(durSum / calls.length) : 0,
  };
}

async function computeOrgBenchmarks(
  organizationId: string,
  weekStart: Date,
): Promise<{ orgRate: number | null; topQuartileRate: number | null }> {
  const weekEnd = new Date(weekStart.getTime() + 7 * 24 * 60 * 60 * 1000);
  // Per-rep rates from raw aggregation.
  const rows = await prisma.$queryRawUnsafe<Array<{ user_id: string | null; total: bigint; qual: bigint }>>(
    `SELECT l."assignedToId" AS user_id,
            COUNT(*)::bigint AS total,
            SUM(CASE WHEN l.status = 'QUALIFIED' THEN 1 ELSE 0 END)::bigint AS qual
       FROM "CallLog" c
       JOIN "Lead" l ON l.id = c."leadId"
      WHERE l."organizationId" = $1
        AND c."createdAt" >= $2
        AND c."createdAt" <  $3
      GROUP BY l."assignedToId"
      HAVING COUNT(*) >= 5`,
    organizationId, weekStart, weekEnd,
  );
  if (!rows.length) return { orgRate: null, topQuartileRate: null };
  type Row = typeof rows[number];
  const rates = rows.map((r: Row) => Number(r.qual) / Number(r.total)).sort((a: number, b: number) => a - b);
  const orgTotal = rows.reduce((s: number, r: Row) => s + Number(r.total), 0);
  const orgQual = rows.reduce((s: number, r: Row) => s + Number(r.qual), 0);
  const orgRate = orgTotal ? orgQual / orgTotal : null;
  const idx = Math.floor(rates.length * 0.75);
  const topQuartileRate = rates[Math.min(idx, rates.length - 1)] ?? null;
  return { orgRate, topQuartileRate };
}

async function sampleTranscripts(
  organizationId: string,
  userId: string | null,
  weekStart: Date,
): Promise<Array<{ callLogId: string; outcome: string; transcript: string }>> {
  const weekEnd = new Date(weekStart.getTime() + 7 * 24 * 60 * 60 * 1000);
  const calls = await prisma.callLog.findMany({
    where: {
      createdAt: { gte: weekStart, lt: weekEnd },
      transcript: { not: null },
      lead: {
        organizationId,
        ...(userId ? { assignedToId: userId } : {}),
      },
    },
    select: {
      id: true, transcript: true,
      lead: { select: { status: true, contact: { select: { deals: { orderBy: { updatedAt: "desc" }, take: 1, select: { stage: true } } } } } },
    },
    take: 50,
  });
  // Bucket so we don't sample 8 wins in a row.
  type Call = typeof calls[number];
  const wins = calls.filter((c: Call) => c.lead?.status === "QUALIFIED" || c.lead?.contact?.deals?.[0]?.stage === "WON");
  const losses = calls.filter((c: Call) => c.lead?.status === "DISQUALIFIED" || c.lead?.contact?.deals?.[0]?.stage === "LOST");
  const others = calls.filter((c: Call) => !wins.includes(c) && !losses.includes(c));
  const picks = [...wins.slice(0, 4), ...losses.slice(0, 3), ...others.slice(0, 1)].slice(0, TRANSCRIPT_SAMPLE_SIZE);
  return picks.map((c) => ({
    callLogId: c.id,
    outcome:
      c.lead?.contact?.deals?.[0]?.stage === "WON"
        ? "WON"
        : c.lead?.contact?.deals?.[0]?.stage === "LOST"
          ? "LOST"
          : c.lead?.status ?? "UNKNOWN",
    transcript: (c.transcript ?? "").slice(0, TRANSCRIPT_CHAR_CAP),
  }));
}

interface ParsedInsight {
  kind: "STRENGTH" | "WEAKNESS" | "ACTION_ITEM" | "COMPARISON";
  title: string;
  body: string;
  evidence?: Array<{ callLogId: string; snippet: string }>;
}

interface ParsedDigest {
  headline: string;
  summary: string;
  insights: ParsedInsight[];
}

async function generateInsights(args: {
  stats: RepStats;
  orgRate: number | null;
  topQuartileRate: number | null;
  transcripts: Array<{ callLogId: string; outcome: string; transcript: string }>;
  isOrgWide: boolean;
}, budget: GeminiBudget): Promise<ParsedDigest | null> {
  const repRate = args.stats.callsTotal ? args.stats.callsQualified / args.stats.callsTotal : 0;
  const sys = `You are a sales coach analysing AI-driven cold call transcripts. Reply ONLY with JSON matching:
{
  "headline": "single sentence (max 110 chars)",
  "summary": "2-3 sentences executive summary",
  "insights": [
    { "kind": "STRENGTH"|"WEAKNESS"|"ACTION_ITEM"|"COMPARISON", "title": "short", "body": "1-2 sentences with concrete wording the rep should use or stop using", "evidence": [{ "callLogId": "...", "snippet": "<=180 chars" }] }
  ]
}
Rules: 3-5 insights total. Always include at least one ACTION_ITEM. Reference real transcript snippets in evidence — never invent. Use the rep vs org comparison numbers when relevant.`;
  const user = JSON.stringify({
    target: args.isOrgWide ? "the entire org" : "this rep",
    stats: { ...args.stats, repQualifiedRate: repRate, orgQualifiedRate: args.orgRate, topQuartileRate: args.topQuartileRate },
    transcripts: args.transcripts,
  });

  // Outside the try: a refusal is for the caller.
  await budget.next();
  try {
    const model = await getModel();
    const r = await model.generateContent([{ text: sys }, { text: user }]);
    await budget.record(geminiTokens(r, sys + user));
    const text = r.response.text().trim();
    const parsed = JSON.parse(text) as ParsedDigest;
    if (!parsed?.insights?.length) return null;
    return parsed;
  } catch (err) {
    logger.warn({ err: describeVendorError(err) }, "[coachingAnalyzer] Gemini parse failed");
    return null;
  }
}

export async function generateDigest(args: {
  organizationId: string;
  userId: string | null;
  weekStart: Date;
}): Promise<{ digestId: string; status: "READY" | "SKIPPED" | "FAILED" }> {
  const stats = await rollupRepStats(args.organizationId, args.userId, args.weekStart);

  // Made before: if this attempt fails, it stays readable as it was.
  const before = await prisma.coachingDigest.findFirst({
    where: { organizationId: args.organizationId, userId: args.userId, weekStartUtc: args.weekStart },
    select: { status: true },
  });
  const failed = (errorMessage: string) =>
    before?.status === "READY" || before?.status === "EMAILED"
      ? { status: before.status }
      : { status: "FAILED" as const, errorMessage, generatedAt: new Date() };

  const digest = await prisma.coachingDigest.upsert({
    where: {
      organizationId_userId_weekStartUtc: {
        organizationId: args.organizationId,
        userId: args.userId,
        weekStartUtc: args.weekStart,
      },
    },
    create: {
      organizationId: args.organizationId,
      userId: args.userId,
      weekStartUtc: args.weekStart,
      ...stats,
      status: "PENDING",
    },
    update: { ...stats, status: "PENDING", errorMessage: null },
  });

  if (stats.callsTotal < MIN_CALLS_FOR_DIGEST) {
    await prisma.coachingDigest.update({
      where: { id: digest.id },
      data: { status: "SKIPPED", generatedAt: new Date() },
    });
    return { digestId: digest.id, status: "SKIPPED" };
  }

  const benchmarks = await computeOrgBenchmarks(args.organizationId, args.weekStart);
  const transcripts = await sampleTranscripts(args.organizationId, args.userId, args.weekStart);
  if (!transcripts.length) {
    await prisma.coachingDigest.update({
      where: { id: digest.id },
      data: {
        status: "SKIPPED",
        generatedAt: new Date(),
        orgQualifiedRate: benchmarks.orgRate,
        topQuartileRate: benchmarks.topQuartileRate,
      },
    });
    return { digestId: digest.id, status: "SKIPPED" };
  }

  let parsed: ParsedDigest | null;
  try {
    const budget = await reserveGemini(args.organizationId);
    parsed = await generateInsights(
      {
        stats,
        orgRate: benchmarks.orgRate,
        topQuartileRate: benchmarks.topQuartileRate,
        transcripts,
        isOrgWide: !args.userId,
      },
      budget,
    );
  } catch (err) {
    // Refused, or the check couldn't be completed (CAL-174).
    await prisma.coachingDigest.update({
      where: { id: digest.id },
      data: failed("ai_limit_reached"),
    });
    throw err;
  }
  if (!parsed) {
    await prisma.coachingDigest.update({
      where: { id: digest.id },
      data: failed("gemini_generation_failed"),
    });
    return { digestId: digest.id, status: "FAILED" };
  }

  // Replace prior insights for this digest (idempotent re-run).
  await prisma.coachingInsight.deleteMany({ where: { digestId: digest.id } });
  await prisma.coachingDigest.update({
    where: { id: digest.id },
    data: {
      headline: parsed.headline.slice(0, 200),
      summary: parsed.summary.slice(0, 1000),
      orgQualifiedRate: benchmarks.orgRate,
      topQuartileRate: benchmarks.topQuartileRate,
      generatedAt: new Date(),
      status: "READY",
    },
  });
  for (let i = 0; i < parsed.insights.length; i++) {
    const ins = parsed.insights[i];
    await prisma.coachingInsight.create({
      data: {
        digestId: digest.id,
        kind: ins.kind,
        title: ins.title.slice(0, 200),
        body: ins.body.slice(0, 2000),
        evidenceJson: ins.evidence ?? undefined,
        rank: i,
      },
    });
  }
  return { digestId: digest.id, status: "READY" };
}

/**
 * Wave F5 — Weekly coaching digest worker.
 *
 * Schedule: Monday 13:00 UTC (after the prior week wraps in every US
 * timezone). For each ACTIVE org:
 *   - Generate one CoachingDigest per User who had ≥ MIN_CALLS_FOR_DIGEST
 *     assigned-lead calls last week.
 *   - Generate one org-wide CoachingDigest (userId = null) so the org
 *     admin gets a roll-up even if no individual user qualifies.
 *   - Email each ready digest via notification-service template
 *     `weeklyCoaching`.
 *
 * Re-runnable: digest rows are upserted on (org, user, weekStart) so a
 * second invocation in the same week regenerates the analysis without
 * duplicating data. Emails skip rows whose `emailedAt` is already set
 * inside the same week to avoid double-sending.
 */

import { Job } from "bullmq";
import { prisma, logger, isOrgBlocked } from "@callora/shared";
import { generateDigest } from "../services/coachingAnalyzer.js";

const NOTIF_URL =
  process.env.NOTIFICATION_SERVICE_URL || "http://notification-service:4008";

function lastWeekMondayUtc(): Date {
  const now = new Date();
  // ISO week: Mon=1..Sun=7. This Monday 00:00 UTC.
  const dow = ((now.getUTCDay() + 6) % 7) + 1;
  const monThis = new Date(Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth(),
    now.getUTCDate() - (dow - 1),
    0, 0, 0, 0,
  ));
  // Last Monday = this Monday minus 7 days.
  return new Date(monThis.getTime() - 7 * 24 * 60 * 60 * 1000);
}

async function emailDigest(digestId: string): Promise<void> {
  const digest = await prisma.coachingDigest.findUnique({
    where: { id: digestId },
    include: { insights: { orderBy: { rank: "asc" } } },
  });
  if (!digest || digest.status !== "READY") return;
  if (digest.emailedAt && digest.emailedAt.getTime() > digest.weekStartUtc.getTime()) return;

  let to: string | null = null;
  let recipientName: string | null = null;
  if (digest.userId) {
    const user = await prisma.user.findUnique({
      where: { id: digest.userId },
      select: { email: true, name: true },
    });
    to = user?.email ?? null;
    recipientName = user?.name ?? null;
  } else {
    // Org-wide digest → primary admin.
    const admin = await prisma.user.findFirst({
      where: { organizationId: digest.organizationId, role: "ADMIN" },
      orderBy: { createdAt: "asc" },
      select: { email: true, name: true },
    });
    to = admin?.email ?? null;
    recipientName = admin?.name ?? null;
  }
  if (!to) return;

  try {
    const r = await fetch(`${NOTIF_URL}/internal/send-email`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        template: "weeklyCoaching",
        to,
        data: {
          recipientName: recipientName ?? "there",
          weekStart: digest.weekStartUtc.toISOString().slice(0, 10),
          stats: {
            callsTotal: digest.callsTotal,
            callsConnected: digest.callsConnected,
            callsQualified: digest.callsQualified,
            callsBooked: digest.callsBooked,
            avgDurationSec: digest.avgDurationSec,
          },
          benchmarks: {
            orgRate: digest.orgQualifiedRate,
            topQuartileRate: digest.topQuartileRate,
          },
          headline: digest.headline,
          summary: digest.summary,
          insights: digest.insights.map((i: typeof digest.insights[number]) => ({
            kind: i.kind,
            title: i.title,
            body: i.body,
          })),
        },
      }),
    });
    if (!r.ok) {
      const body = await r.text().catch(() => "");
      await prisma.coachingDigest.update({
        where: { id: digestId },
        data: { status: "FAILED", errorMessage: `email_${r.status}:${body.slice(0, 200)}` },
      });
      return;
    }
    await prisma.coachingDigest.update({
      where: { id: digestId },
      data: { status: "EMAILED", emailedAt: new Date() },
    });
  } catch (err) {
    await prisma.coachingDigest.update({
      where: { id: digestId },
      data: { status: "FAILED", errorMessage: (err as Error).message },
    });
  }
}

export async function coachingDigestWorker(_job: Job): Promise<{ generated: number; emailed: number }> {
  const weekStart = lastWeekMondayUtc();
  const orgs = await prisma.organization.findMany({
    // Organisations being deleted get no Gemini analysis or email (CAL-070).
    where: { status: { in: ["TRIAL", "ACTIVE"] }, gdprDeletedAt: null },
    select: { id: true },
  });
  let generated = 0;
  let emailed = 0;

  for (const org of orgs) {
    // Per-user digests (only users that own at least one call last week).
    const weekEnd = new Date(weekStart.getTime() + 7 * 24 * 60 * 60 * 1000);
    const userRows = await prisma.$queryRawUnsafe<Array<{ user_id: string }>>(
      `SELECT DISTINCT l."assignedToId" AS user_id
         FROM "CallLog" c
         JOIN "Lead" l ON l.id = c."leadId"
        WHERE l."organizationId" = $1
          AND l."assignedToId" IS NOT NULL
          AND c."createdAt" >= $2
          AND c."createdAt" <  $3`,
      org.id, weekStart, weekEnd,
    );

    for (const u of userRows) {
      try {
        // Blocked or marked since the list was loaded (CAL-070, CAL-124).
        if (await isOrgBlocked(org.id)) break;
        const r = await generateDigest({
          organizationId: org.id,
          userId: u.user_id,
          weekStart,
        });
        generated++;
        if (r.status === "READY") {
          await emailDigest(r.digestId);
          emailed++;
        }
      } catch (err) {
        logger.warn(
          { err: (err as Error).message, orgId: org.id, userId: u.user_id },
          "[coachingDigestWorker] per-user digest failed",
        );
      }
    }

    // Org-wide digest.
    try {
      if (await isOrgBlocked(org.id)) continue;
      const r = await generateDigest({
        organizationId: org.id,
        userId: null,
        weekStart,
      });
      generated++;
      if (r.status === "READY") {
        await emailDigest(r.digestId);
        emailed++;
      }
    } catch (err) {
      logger.warn(
        { err: (err as Error).message, orgId: org.id },
        "[coachingDigestWorker] org-wide digest failed",
      );
    }
  }

  return { generated, emailed };
}

/**
 * Wave F5 — Weekly coaching digest worker.
 *
 * Schedule: Monday 13:00 UTC (after the prior week wraps in every US
 * timezone). For each ACTIVE org:
 *   - Generate one CoachingDigest per User who had ≥ MIN_CALLS_FOR_DIGEST
 *     assigned-lead calls last week. Not in a one-person company, where it
 *     would nearly be the team's report again (CAL-318).
 *   - Generate one org-wide CoachingDigest (userId = null) for the first
 *     admin (CAL-085, D-038).
 *   - Email each ready digest via notification-service template
 *     `weeklyCoaching`.
 *
 * Re-runnable: digest rows are upserted on (org, user, weekStart) so a
 * second invocation in the same week regenerates the analysis without
 * duplicating data. A user's digest whose `emailedAt` is set is neither
 * generated nor sent again.
 */

import { Job } from "bullmq";
import { prisma, logger, isOrgBlocked, refusalAnswer, internalHeaders, reportError } from "@callora/shared";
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

/**
 * The digest itself is fine, so it stays READY and can be opened. Unless its email may
 * have been sent, the claim is given back so that a later run can send it.
 */
async function notSent(digestId: string, errorMessage: string, maybeSent: boolean): Promise<void> {
  await prisma.coachingDigest.update({
    where: { id: digestId },
    data: { errorMessage, ...(!maybeSent && { emailedAt: null }) },
  });
}

async function emailDigest(digestId: string): Promise<void> {
  const digest = await prisma.coachingDigest.findUnique({
    where: { id: digestId },
    include: { insights: { orderBy: { rank: "asc" } } },
  });
  if (!digest || digest.status !== "READY") return;
  if (digest.emailedAt) return;

  let to: string | null = null;
  let recipientName: string | null = null;
  if (digest.userId) {
    // An old wrong link can name another customer's user (CAL-120).
    const user = await prisma.user.findFirst({
      where: { id: digest.userId, organizationId: digest.organizationId },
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

  // Blocked or marked while Gemini was answering (CAL-070, CAL-124).
  if (await isOrgBlocked(digest.organizationId)) return;

  // Claimed before sending: of two runs at once only one sends, and one that stops
  // here isn't sent again (CAL-182).
  const { count } = await prisma.coachingDigest.updateMany({
    where: { id: digestId, status: "READY", emailedAt: null },
    data: { emailedAt: new Date() },
  });
  if (!count) return;

  let refused = false;
  try {
    const r = await fetch(`${NOTIF_URL}/internal/send-email`, {
      method: "POST",
      headers: internalHeaders(),
      body: JSON.stringify({
        template: "weeklyCoaching",
        to,
        data: {
          team: !digest.userId,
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
      // 502: it may have been sent (CAL-163).
      refused = r.status !== 502;
      await notSent(digestId, `email_${r.status}`, !refused);
      return;
    }
    // Not sent to someone who unsubscribed (CAL-217). `emailedAt` still says that
    // this week is done, so that it isn't written, and paid for, again.
    const skipped = ((await r.json().catch(() => null)) as { skipped?: unknown } | null)?.skipped === true;
    await prisma.coachingDigest.update({
      where: { id: digestId },
      data: { ...(!skipped && { status: "EMAILED" as const }), emailedAt: new Date() },
    });
  } catch (err) {
    reportError("job", "campaign-service", err);
    // No answer: it may have been sent, unless there was no connection at all.
    const code = (err as { cause?: { code?: string } })?.cause?.code;
    await notSent(digestId, "email_failed", !refused && code !== "ECONNREFUSED" && code !== "ENOTFOUND");
  }
}

export async function coachingDigestWorker(
  _job: Job,
): Promise<{ generated: number; emailed: number }> {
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
    const userRows = await prisma.$queryRaw<Array<{ user_id: string }>>`
      SELECT DISTINCT l."assignedToId" AS user_id
         FROM "CallLog" c
         JOIN "Lead" l ON l.id = c."leadId"
         JOIN "User" u ON u.id = l."assignedToId" AND u."organizationId" = l."organizationId"
          AND u."deletedAt" IS NULL
        WHERE l."organizationId" = ${org.id}
          AND c."createdAt" >= ${weekStart}
          AND c."createdAt" <  ${weekEnd}`;

    let refused = false;
    const alone = (await prisma.user.count({ where: { organizationId: org.id } })) === 1;
    for (const u of alone ? [] : userRows) {
      try {
        // Blocked or marked since the list was loaded (CAL-070, CAL-124).
        if (await isOrgBlocked(org.id)) break;
        // Already sent: don't pay for it again or reset its status (CAL-174).
        const sent = await prisma.coachingDigest.findFirst({
          where: { organizationId: org.id, userId: u.user_id, weekStartUtc: weekStart, emailedAt: { not: null } },
          select: { id: true },
        });
        if (sent) continue;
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
        const refusal = refusalAnswer(err);
        logger.warn(
          { organizationId: org.id, code: refusal?.error ?? (err as { code?: unknown } | null)?.code },
          "[coachingDigestWorker] per-user digest failed",
        );
        // The customer's other digests would be refused too.
        if (refusal) {
          refused = true;
          break;
        }
      }
    }
    if (refused) continue;

    // Org-wide digest.
    try {
      if (await isOrgBlocked(org.id)) continue;
      // As for the users' digests: not paid for twice.
      const sent = await prisma.coachingDigest.findFirst({
        where: { organizationId: org.id, userId: null, weekStartUtc: weekStart, emailedAt: { not: null } },
        select: { id: true },
      });
      if (sent) continue;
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
        { organizationId: org.id, code: refusalAnswer(err)?.error ?? (err as { code?: unknown } | null)?.code },
        "[coachingDigestWorker] org-wide digest failed",
      );
    }
  }

  return { generated, emailed };
}

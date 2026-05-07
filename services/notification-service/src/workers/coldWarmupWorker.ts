/**
 * Cold-email warmup ramp.
 *
 * Daily job (BullMQ repeatable, fires every 24h) that ramps each WARMING
 * domain's `dailyCapCurrent` by `warmupRampPerDay` toward `dailyCapTarget`.
 * When current >= target the domain auto-promotes to ACTIVE.
 *
 * COOLDOWN domains are NOT ramped — they stay frozen until manual unsuspend.
 *
 * Future (Wave D): pull Google Postmaster spam-rate + bounce/complaint
 * counters here and auto-cool domains that exceeded thresholds yesterday.
 */

import type { Job } from "bullmq";
import { prisma, logger } from "@callora/shared";
import {
  fetchYesterdayStats,
  summarizeIpReputation,
} from "../lib/postmaster.js";
import { fetchSnds, summarizeSnds } from "../lib/snds.js";

const SPAM_RATE_AUTO_COOLDOWN = Number(
  process.env.COLD_EMAIL_SPAM_RATE_PAUSE_THRESHOLD || 0.003,
); // Google's "bad" line is 0.3%
const COOLDOWN_HOURS = 24;

/**
 * Pull yesterday's Postmaster traffic stats for a domain, write a
 * ColdEmailDomainReputation row, and return the recommended action:
 *   - 'cooldown' : spam rate too high or domain rep is BAD
 *   - 'halve'    : IP reputation is LOW or DKIM/DMARC ratio < 0.95
 *   - 'ok'       : healthy
 *   - 'no_data'  : Postmaster returned nothing (low volume / not configured)
 */
async function refreshDomainReputation(
  domainId: string,
  domain: string,
): Promise<"cooldown" | "halve" | "ok" | "no_data"> {
  const stats = await fetchYesterdayStats(domain);
  if (!stats) return "no_data";

  const ipRep = summarizeIpReputation(stats.ipReputations);
  await prisma.coldEmailDomainReputation
    .upsert({
      where: {
        domainId_date: {
          domainId,
          date: new Date(stats.date),
        },
      },
      update: {
        spamRate: stats.spamRate ?? null,
        ipReputation: ipRep ?? null,
        domainReputation: stats.domainReputation ?? null,
      },
      create: {
        domainId,
        date: new Date(stats.date),
        spamRate: stats.spamRate ?? null,
        ipReputation: ipRep ?? null,
        domainReputation: stats.domainReputation ?? null,
        bounceCount: 0,
        complaintCount: 0,
        blacklistHits: [],
      },
    })
    .catch((err: unknown) =>
      logger.warn(
        { err: (err as Error).message, domainId },
        "[cold-warmup] reputation upsert failed",
      ),
    );

  if (
    (stats.spamRate ?? 0) > SPAM_RATE_AUTO_COOLDOWN ||
    stats.domainReputation === "BAD"
  ) {
    return "cooldown";
  }
  if (
    ipRep === "LOW" ||
    (stats.dkimSuccessRatio !== undefined && stats.dkimSuccessRatio < 0.95) ||
    (stats.dmarcSuccessRatio !== undefined && stats.dmarcSuccessRatio < 0.95)
  ) {
    return "halve";
  }
  return "ok";
}

export async function coldWarmupTick(_job: Job): Promise<void> {
  const warming = await prisma.coldEmailDomain.findMany({
    where: { status: "WARMING" },
  });

  let ramped = 0;
  let promoted = 0;

  for (const d of warming) {
    const next = Math.min(
      d.dailyCapTarget,
      d.dailyCapCurrent + d.warmupRampPerDay,
    );
    if (next >= d.dailyCapTarget) {
      await prisma.coldEmailDomain.update({
        where: { id: d.id },
        data: { dailyCapCurrent: next, status: "ACTIVE" },
      });
      promoted++;
    } else {
      await prisma.coldEmailDomain.update({
        where: { id: d.id },
        data: { dailyCapCurrent: next },
      });
      ramped++;
    }
  }

  // Auto-restore COOLDOWN domains whose cooldown window has expired. Status
  // moves back to WARMING (ramp resumes from current cap, NOT from 0).
  const expired = await prisma.coldEmailDomain.findMany({
    where: { status: "COOLDOWN", cooldownUntil: { lte: new Date() } },
  });
  let restored = 0;
  for (const d of expired) {
    await prisma.coldEmailDomain.update({
      where: { id: d.id },
      data: {
        status: "WARMING",
        cooldownUntil: null,
        // Halve the cap on restore to be conservative.
        dailyCapCurrent: Math.max(20, Math.floor(d.dailyCapCurrent / 2)),
      },
    });
    restored++;
  }

  // Wave D — daily Postmaster reputation pull. Runs across ALL pool
  // domains (including ACTIVE), feeds findings back into status + caps.
  const allDomains = await prisma.coldEmailDomain.findMany({
    where: { status: { in: ["WARMING", "ACTIVE", "COOLDOWN"] } },
  });
  let cooledFromPostmaster = 0;
  let halvedFromPostmaster = 0;
  for (const d of allDomains) {
    const action = await refreshDomainReputation(d.id, d.domain);
    if (action === "cooldown" && d.status !== "COOLDOWN") {
      await prisma.coldEmailDomain.update({
        where: { id: d.id },
        data: {
          status: "COOLDOWN",
          cooldownUntil: new Date(Date.now() + COOLDOWN_HOURS * 60 * 60 * 1000),
          consecutiveBadDays: { increment: 1 },
          reputationScore: Math.max(0, d.reputationScore - 25),
        },
      });
      cooledFromPostmaster++;
    } else if (action === "halve" && d.dailyCapCurrent > 20) {
      await prisma.coldEmailDomain.update({
        where: { id: d.id },
        data: {
          dailyCapCurrent: Math.max(20, Math.floor(d.dailyCapCurrent / 2)),
          consecutiveBadDays: { increment: 1 },
          reputationScore: Math.max(0, d.reputationScore - 5),
        },
      });
      halvedFromPostmaster++;
    } else if (action === "ok") {
      await prisma.coldEmailDomain.update({
        where: { id: d.id },
        data: {
          consecutiveBadDays: 0,
          reputationScore: Math.min(100, d.reputationScore + 1),
        },
      });
    }
  }

  // Wave E — Microsoft SNDS pull. Per-IP reputation; we apply a global
  // penalty when ANY registered IP is RED or has trap hits, since the
  // shared Resend pool means a bad IP affects every domain.
  const sndsRows = await fetchSnds();
  if (sndsRows.length) {
    const summary = summarizeSnds(sndsRows);
    if (summary.worstFilterResult === "RED" || summary.totalTrapHits > 0) {
      logger.warn(
        { summary },
        "[cold-warmup] SNDS shows degraded IP reputation — halving caps",
      );
      // Halve current caps across all WARMING/ACTIVE domains.
      const downgrade = await prisma.coldEmailDomain.findMany({
        where: { status: { in: ["WARMING", "ACTIVE"] } },
      });
      for (const d of downgrade) {
        if (d.dailyCapCurrent > 20) {
          await prisma.coldEmailDomain.update({
            where: { id: d.id },
            data: {
              dailyCapCurrent: Math.max(20, Math.floor(d.dailyCapCurrent / 2)),
              consecutiveBadDays: { increment: 1 },
              reputationScore: Math.max(0, d.reputationScore - 5),
            },
          });
        }
      }
    } else if (summary.worstFilterResult === "GREEN") {
      // Reward — small bump.
      await prisma.coldEmailDomain.updateMany({
        where: { status: "ACTIVE" },
        data: { consecutiveBadDays: 0 },
      });
    }
  }

  if (
    ramped ||
    promoted ||
    restored ||
    cooledFromPostmaster ||
    halvedFromPostmaster
  ) {
    logger.info(
      {
        ramped,
        promoted,
        restored,
        cooledFromPostmaster,
        halvedFromPostmaster,
        sndsRowsSeen: sndsRows.length,
      },
      "[cold-warmup] daily ramp complete",
    );
  }
}

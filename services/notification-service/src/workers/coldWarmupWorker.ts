/**
 * Cold-email warmup ramp.
 *
 * Daily job (BullMQ repeatable, fires every 24h) that ramps each WARMING
 * domain's `dailyCapCurrent` by `warmupRampPerDay` toward `dailyCapTarget`.
 * When current >= target the domain auto-promotes to ACTIVE.
 *
 * Before that, every WARMING, ACTIVE and VERIFYING domain is read from Resend,
 * and every COOLDOWN domain whose time is up (CAL-126).
 *
 * COOLDOWN domains are not ramped. When the cooldown ends, a verified domain
 * goes back to WARMING and any other to VERIFYING.
 *
 * Every write applies only if the domain still has the status it was read with
 * (`changeDomain`), and scores move by increments, never from a value read
 * earlier (CAL-046).
 *
 * Future (Wave D): pull Google Postmaster spam-rate + bounce/complaint
 * counters here and auto-cool domains that exceeded thresholds yesterday.
 */

import { setTimeout as sleep } from "node:timers/promises";
import { releaseUnusedDomains } from "../lib/domainRelease.js";
import type { Job } from "bullmq";
import { prisma, logger, reportError } from "@callora/shared";
import {
  fetchYesterdayStats,
  summarizeIpReputation,
} from "../lib/postmaster.js";
import { changeDomain, cooldownEnd, isVerified, VERIFIED, type DomainRead } from "../lib/domainStatus.js";
import { POOL_POINTS_BACK } from "../lib/poolUse.js";
import { fetchSnds, summarizeSnds } from "../lib/snds.js";
import { applyDomainRead, readDomain } from "../lib/domainCheck.js";
import { describeVendorError } from "../lib/vendorError.js";

/** Between two domain reads, to stay under Resend's request limit. */
const CHECK_PAUSE_MS = 1_000;

/** A domain that couldn't be read for this long counts as unverified. */
const MAX_READ_AGE_MS = 7 * 24 * 60 * 60 * 1000;

const SPAM_RATE_AUTO_COOLDOWN = Number(
  process.env.COLD_EMAIL_SPAM_RATE_PAUSE_THRESHOLD || 0.003,
); // Google's "bad" line is 0.3%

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

/** Halve the cap, unless the status or the cap changed since the read. */
function halveCap(d: DomainRead & { dailyCapCurrent: number }): Promise<boolean> {
  return changeDomain(
    d,
    d.status,
    {
      dailyCapCurrent: Math.max(20, Math.floor(d.dailyCapCurrent / 2)),
      consecutiveBadDays: { increment: 1 },
      reputationScore: { increment: -5 },
    },
    "job",
    { where: { dailyCapCurrent: d.dailyCapCurrent } },
  );
}

/** Take the verification from a domain whose last successful read is too old. */
async function expireOldRead(d: DomainRead & { lastVerifiedAt: Date | null }, now: Date): Promise<void> {
  if (d.lastVerifiedAt && now.getTime() - d.lastVerifiedAt.getTime() < MAX_READ_AGE_MS) return;
  try {
    await changeDomain(
      d,
      d.status === "COOLDOWN" ? "COOLDOWN" : "VERIFYING",
      { spfVerified: false, dkimVerified: false, dmarcVerified: false },
      "job",
      // Someone may have pressed verify since the list was loaded.
      { where: { lastVerifiedAt: d.lastVerifiedAt } },
    );
  } catch (err) {
    logger.error({ domainId: d.id, err: (err as Error)?.name }, "[cold-warmup] old check not cleared");
  }
}

/**
 * Read each domain that can send, is waiting for DNS, or is about to leave its
 * cooldown. One that can't be read is left as it is for a week, then it stops
 * sending until a read says it is verified.
 */
async function checkDomains(now: Date): Promise<void> {
  const domains = await prisma.coldEmailDomain.findMany({
    where: {
      resendDomainId: { not: null },
      OR: [
        { status: { in: ["WARMING", "ACTIVE", "VERIFYING"] } },
        { status: "COOLDOWN", cooldownUntil: { lte: now } },
      ],
    },
  });
  let failed = 0;
  for (const [i, d] of domains.entries()) {
    if (i > 0) await sleep(CHECK_PAUSE_MS);
    try {
      const readAt = new Date();
      await applyDomainRead(d, await readDomain(d.resendDomainId!), readAt, "job");
    } catch (err) {
      failed++;
      logger.warn(
        { domainId: d.id, err: describeVendorError(err) },
        "[cold-warmup] domain check failed",
      );
      await expireOldRead(d, now);
    }
  }
  if (failed * 2 > domains.length) {
    reportError("job", "notification-service", new Error("Most sender domain checks failed"), "cold-warmup/domain-check");
  }
}

export async function coldWarmupTick(_job: Job): Promise<void> {
  const warming = await prisma.coldEmailDomain.findMany({
    where: { status: "WARMING" },
  });

  // Checked after the list above is loaded, so a domain verified today isn't
  // ramped today. The writes below filter on the flags as they are now.
  const now = new Date();
  await checkDomains(now);

  let ramped = 0;
  let promoted = 0;

  for (const d of warming) {
    const next = Math.min(
      d.dailyCapTarget,
      d.dailyCapCurrent + d.warmupRampPerDay,
    );
    const promote = next >= d.dailyCapTarget;
    const changed = await changeDomain(
      d,
      promote ? "ACTIVE" : "WARMING",
      { dailyCapCurrent: next },
      "job",
      { where: { ...VERIFIED, dailyCapCurrent: d.dailyCapCurrent } },
    );
    if (!changed) continue;
    if (promote) promoted++;
    else ramped++;
  }

  // Restore COOLDOWN domains whose cooldown window has expired. A verified one
  // moves back to WARMING (ramp resumes from current cap, NOT from 0). `now` is
  // the time of the check: a cooldown that ended since waits for the next one.
  const expired = await prisma.coldEmailDomain.findMany({
    where: { status: "COOLDOWN", cooldownUntil: { lte: now } },
  });
  let restored = 0;
  for (const d of expired) {
    const to = isVerified(d) ? "WARMING" : "VERIFYING";
    const changed = await changeDomain(
      d,
      to,
      {
        cooldownUntil: null,
        // Halve the cap on restore to be conservative.
        dailyCapCurrent: Math.max(20, Math.floor(d.dailyCapCurrent / 2)),
      },
      "job",
      // A cooldown extended or a cap changed since the read stays.
      {
        where: {
          cooldownUntil: { lte: now },
          dailyCapCurrent: d.dailyCapCurrent,
          ...(to === "WARMING" ? VERIFIED : {}),
        },
      },
    );
    if (changed) restored++;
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
      const changed = await changeDomain(
        d,
        "COOLDOWN",
        {
          cooldownUntil: cooldownEnd(d.cooldownUntil, new Date()),
          consecutiveBadDays: { increment: 1 },
          reputationScore: { increment: -25 },
        },
        "job",
        // The Postmaster requests take time: an end set meanwhile stays.
        { where: { cooldownUntil: d.cooldownUntil } },
      );
      if (changed) cooledFromPostmaster++;
    } else if (action === "halve" && d.dailyCapCurrent > 20) {
      if (await halveCap(d)) halvedFromPostmaster++;
    } else if (action === "ok" || (action === "no_data" && d.organizationId === null)) {
      await changeDomain(
        d,
        d.status,
        {
          ...(action === "ok" && { consecutiveBadDays: 0 }),
          reputationScore: { increment: d.organizationId === null ? POOL_POINTS_BACK : 1 },
        },
        "job",
      );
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
        if (d.dailyCapCurrent > 20) await halveCap(d);
      }
    } else if (summary.worstFilterResult === "GREEN") {
      // Reward — small bump.
      await prisma.coldEmailDomain.updateMany({
        where: { status: "ACTIVE" },
        data: { consecutiveBadDays: 0 },
      });
    }
  }

  // Last, so that a failure here leaves the rest done.
  await releaseUnusedDomains(now, CHECK_PAUSE_MS);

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

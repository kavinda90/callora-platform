/**
 * Wave O3 — Per-tenant concurrency gate.
 *
 * One sorted set per org: a member per job holding a slot, scored with the time
 * it expires (CAL-081). A counter leaked: after crashes every try renewed its
 * expiry, so it refused for ever. The holder renews its own member while it
 * runs, so a dead one's slot frees itself. A rerun of a job takes its own slot
 * back.
 *
 * The cap per org comes from `TenantConcurrency.callConcurrency`
 * (default 2). Look-up is cached in-memory for 30s to keep the hot
 * path single-Redis-roundtrip.
 */

import { redisConnection } from "./queue.js";
import { prisma, logger, describeVendorError } from "@callora/shared";

const SLOT_KEY_PREFIX = "callora:slots:";
const SLOT_TTL_MS = 180_000;
export const SLOT_RENEW_MS = 30_000;
const CAP_CACHE_MS = 30_000;

interface CapEntry {
  cap: number;
  throttledUntil: number; // 0 = not throttled
  fetchedAt: number;
}
const _capCache = new Map<string, CapEntry>();

async function getCap(organizationId: string): Promise<{ cap: number; throttledUntil: number }> {
  const cached = _capCache.get(organizationId);
  if (cached && Date.now() - cached.fetchedAt < CAP_CACHE_MS) {
    return { cap: cached.cap, throttledUntil: cached.throttledUntil };
  }
  const row = await prisma.tenantConcurrency.findUnique({ where: { organizationId } });
  const cap = row?.callConcurrency ?? Number(process.env.DEFAULT_CALL_CONCURRENCY || 2);
  const throttledUntil = row?.throttledUntil ? row.throttledUntil.getTime() : 0;
  _capCache.set(organizationId, { cap, throttledUntil, fetchedAt: Date.now() });
  return { cap, throttledUntil };
}

export function bustConcurrencyCache(organizationId?: string): void {
  if (organizationId) _capCache.delete(organizationId);
  else _capCache.clear();
}

export interface SlotAcquisition {
  acquired: boolean;
  reason?: "cap" | "throttled";
  retryDelayMs?: number;
}

export async function acquireSlot(organizationId: string, jobId: string): Promise<SlotAcquisition> {
  const { cap, throttledUntil } = await getCap(organizationId);
  if (throttledUntil && Date.now() < throttledUntil) {
    return { acquired: false, reason: "throttled", retryDelayMs: Math.min(throttledUntil - Date.now(), 60_000) };
  }
  const key = SLOT_KEY_PREFIX + organizationId;
  const now = Date.now();
  const tx = redisConnection.multi();
  tx.zremrangebyscore(key, "-inf", now);
  tx.zadd(key, now + SLOT_TTL_MS, jobId);
  tx.zcard(key);
  tx.pexpire(key, SLOT_TTL_MS);
  const results = (await tx.exec()) as Array<[Error | null, number | string]> | null;
  const failed = results?.find(([err]) => err)?.[0];
  if (!results || failed) throw failed ?? new Error("slot transaction aborted");
  if (Number(results[2][1]) > cap) {
    await redisConnection.zrem(key, jobId).catch(() => {});
    return { acquired: false, reason: "cap", retryDelayMs: 2_500 + Math.floor(Math.random() * 2_500) };
  }
  return { acquired: true };
}

export async function renewSlot(organizationId: string, jobId: string): Promise<void> {
  const key = SLOT_KEY_PREFIX + organizationId;
  await redisConnection.zadd(key, "XX", Date.now() + SLOT_TTL_MS, jobId);
  await redisConnection.pexpire(key, SLOT_TTL_MS);
}

export async function releaseSlot(organizationId: string, jobId: string): Promise<void> {
  try {
    await redisConnection.zrem(SLOT_KEY_PREFIX + organizationId, jobId);
  } catch (err) {
    logger.warn({ err: describeVendorError(err), organizationId }, "[concurrency] release failed");
  }
}

/**
 * Snapshot of every active org's slot usage — used by the noisy-
 * neighbor breaker and the admin dashboard.
 */
export async function snapshotInFlight(): Promise<Array<{ organizationId: string; inFlight: number }>> {
  const keys = await redisConnection.keys(`${SLOT_KEY_PREFIX}*`);
  const now = Date.now();
  return Promise.all(
    keys.map(async (k) => ({
      organizationId: k.slice(SLOT_KEY_PREFIX.length),
      inFlight: await redisConnection.zcount(k, now, "+inf"),
    })),
  );
}

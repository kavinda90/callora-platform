/**
 * Wave O3 — Per-tenant concurrency gate.
 *
 * Implemented as a Redis-backed atomic counter (one key per org). The
 * BullMQ worker calls `acquireSlot(orgId)` before processing a job; if
 * the org is already at its concurrency cap (or globally throttled by
 * the noisy-neighbor breaker), the job is re-queued with a small
 * delay rather than processed.
 *
 * Slots are released via `releaseSlot(orgId)` in a finally block so a
 * crashed worker eventually frees its slots via the TTL safety net
 * (we set EX 600 on every increment).
 *
 * The cap per org comes from `TenantConcurrency.callConcurrency`
 * (default 2). Look-up is cached in-memory for 30s to keep the hot
 * path single-Redis-roundtrip.
 */

import { redisConnection } from "./queue.js";
import { prisma, logger } from "@callora/shared";

const SLOT_KEY_PREFIX = "callora:concurrency:";
const SLOT_TTL_SECONDS = 600;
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

export async function acquireSlot(organizationId: string): Promise<SlotAcquisition> {
  const { cap, throttledUntil } = await getCap(organizationId);
  if (throttledUntil && Date.now() < throttledUntil) {
    return { acquired: false, reason: "throttled", retryDelayMs: Math.min(throttledUntil - Date.now(), 60_000) };
  }
  const key = SLOT_KEY_PREFIX + organizationId;
  // INCR + read in one round-trip via a tiny pipeline. We can't use
  // SETNX here because we want N-way concurrency, not a single mutex.
  const tx = redisConnection.multi();
  tx.incr(key);
  tx.expire(key, SLOT_TTL_SECONDS);
  const results = (await tx.exec()) as Array<[Error | null, number | string]>;
  const next = Number(results?.[0]?.[1] ?? 0);
  if (next > cap) {
    // Roll back our increment so we don't poison the counter.
    await redisConnection.decr(key).catch(() => {});
    return { acquired: false, reason: "cap", retryDelayMs: 2_500 + Math.floor(Math.random() * 2_500) };
  }
  return { acquired: true };
}

export async function releaseSlot(organizationId: string): Promise<void> {
  const key = SLOT_KEY_PREFIX + organizationId;
  try {
    const remaining = await redisConnection.decr(key);
    if (remaining <= 0) {
      await redisConnection.del(key).catch(() => {});
    }
  } catch (err) {
    logger.warn({ err: (err as Error).message, organizationId }, "[concurrency] release failed");
  }
}

/**
 * Snapshot of every active org's slot usage — used by the noisy-
 * neighbor breaker and the admin dashboard.
 */
export async function snapshotInFlight(): Promise<Array<{ organizationId: string; inFlight: number }>> {
  const keys = await redisConnection.keys(`${SLOT_KEY_PREFIX}*`);
  if (!keys.length) return [];
  const vals = await redisConnection.mget(...keys);
  return keys.map((k, i) => ({
    organizationId: k.slice(SLOT_KEY_PREFIX.length),
    inFlight: Number(vals[i] ?? 0),
  }));
}

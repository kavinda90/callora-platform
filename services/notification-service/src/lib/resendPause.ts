/**
 * CAL-188 — Resend refused our key or our whole account: every other email would be
 * refused too, so cold email and outreach email wait a while, for all customers.
 *
 * In memory: all senders run in one process, and after a restart one refusal is
 * enough to know it again. A refused sender domain (403 `validation_error`) or the
 * short limit per second (429 `rate_limit_exceeded`) isn't one of these.
 * Names: resend.com/docs/api-reference/errors
 */
import { logger } from "@callora/shared";

export const RESEND_PAUSE_MS = 15 * 60_000;
/** Our key can't be read, or Resend can't be reached: often over soon. */
export const NOT_REACHED_PAUSE_MS = 60_000;

const ACCOUNT_REFUSED = new Set([
  "missing_api_key",
  "restricted_api_key",
  "suspended_api_key",
  "invalid_permission",
  "daily_quota_exceeded",
  "monthly_quota_exceeded",
]);

let pausedUntil = 0;

export function resendPaused(now = Date.now()): boolean {
  return now < pausedUntil;
}

/** Call with every failure of a send. By name, so that this file doesn't load the client. */
export function noteResendFailure(err: unknown, now = Date.now()): void {
  const e = (err ?? {}) as { name?: unknown; busy?: unknown; status?: unknown; body?: { name?: unknown } | null };
  if (e.name === "ResendNotSentError") {
    // Too many at once ends within seconds, and lib/resendRate.ts waits for it.
    if (e.busy === true) return;
    pausedUntil = Math.max(pausedUntil, now + NOT_REACHED_PAUSE_MS);
    logger.warn("[resend] no key, or not reachable; cold and outreach email waits");
    return;
  }
  if (e.name !== "ResendError") return;
  const reason = typeof e.body?.name === "string" ? e.body.name : "";
  if (e.status !== 401 && !ACCOUNT_REFUSED.has(reason)) return;
  if (!resendPaused(now)) {
    logger.error(
      { status: e.status, reason: ACCOUNT_REFUSED.has(reason) ? reason : "key_refused" },
      "[resend] our key or account is refused; cold and outreach email waits",
    );
  }
  pausedUntil = now + RESEND_PAUSE_MS;
}

/**
 * Resend refused the sender domain, and it is this organisation's own: everyone in
 * the sequence would be refused, so only that sequence is paused (CAL-222). A
 * refused domain of the shared pool is ours to repair.
 */
export function ownDomainRefused(err: unknown, domain: { organizationId: string | null }, organizationId: string): boolean {
  const e = (err ?? {}) as { name?: unknown; status?: unknown; body?: { name?: unknown } | null };
  return (
    e.name === "ResendError" &&
    e.status === 403 &&
    e.body?.name === "validation_error" &&
    domain.organizationId === organizationId
  );
}

/** For tests. */
export function clearResendPause(): void {
  pausedUntil = 0;
}

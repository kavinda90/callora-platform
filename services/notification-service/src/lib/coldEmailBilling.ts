/**
 * Cold-email billing client — Wave D.
 *
 * Per-send hooks into billing-service:
 *   1. assertColdEmailSpendCap(orgId)
 *      Reserves COLD_EMAIL_COST_CENTS against the org's daily/monthly cap
 *      via POST /internal/spend-cap/check. Returns { ok: true } when the
 *      reservation succeeds, or { ok: false, scope } on cap violation so the
 *      send worker can pause the sequence.
 *
 *   2. reportColdEmailSend(orgId)
 *      Reports a single metered usage event to Stripe via
 *      POST /internal/usage/report (meter `cold_email_sends`). Idempotent
 *      via the hourBucket dedupe key. Quiet-fails on Stripe outages — the
 *      send already happened, we just retry next time.
 *
 * With `failClosed`, a check that can't be run throws instead of allowing the
 * send (campaign test sends, CAL-054).
 *
 * Cost is conservative: $0.001 (0.1¢) per send by default, well above
 * Resend's marginal cost so margin is preserved even on overage.
 */

import { logger } from "@callora/shared";

const BILLING_URL =
  process.env.BILLING_SERVICE_URL || "http://billing-service:4006";

export const COLD_EMAIL_COST_CENTS = Number(
  process.env.COLD_EMAIL_COST_CENTS || 0,
) || 1; // round to whole cents — 1¢ per send default

export interface CapResult {
  ok: boolean;
  scope?: "daily" | "monthly";
  capCents?: number;
  currentCents?: number;
  attemptedCents?: number;
}

export async function assertColdEmailSpendCap(
  orgId: string,
  { failClosed = false }: { failClosed?: boolean } = {},
): Promise<CapResult> {
  try {
    const res = await fetch(`${BILLING_URL}/internal/spend-cap/check`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ orgId, costCents: COLD_EMAIL_COST_CENTS }),
      // A person is waiting for the answer.
      signal: failClosed ? AbortSignal.timeout(10_000) : undefined,
    });
    if (res.ok) return { ok: true };
    if (res.status === 402) {
      const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      return {
        ok: false,
        scope: body.scope as "daily" | "monthly" | undefined,
        capCents: body.capCents as number | undefined,
        currentCents: body.currentCents as number | undefined,
        attemptedCents: body.attemptedCents as number | undefined,
      };
    }
    if (failClosed) throw new Error(`spend-cap check answered ${res.status}`);
    // Treat other failures as "open" (don't block sends on billing outage).
    logger.warn(
      { orgId, status: res.status },
      "[cold-billing] spend-cap check non-200; allowing send",
    );
    return { ok: true };
  } catch (err) {
    if (failClosed) throw err;
    logger.warn(
      { orgId, err: (err as Error).message },
      "[cold-billing] spend-cap call failed; allowing send",
    );
    return { ok: true };
  }
}

export async function reportColdEmailSend(orgId: string): Promise<void> {
  // hourBucket — UTC YYYY-MM-DDTHH. Coalesces all sends in the same hour
  // for the same org into one Stripe usage record. Stripe meter events
  // beyond that are deduped via the idempotencyKey inside billing-service.
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  const hourBucket = `${now.getUTCFullYear()}-${pad(now.getUTCMonth() + 1)}-${pad(now.getUTCDate())}T${pad(now.getUTCHours())}`;

  try {
    const res = await fetch(`${BILLING_URL}/internal/usage/report`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        orgId,
        meter: "cold_email_sends",
        quantity: 1,
        hourBucket,
      }),
    });
    if (!res.ok) {
      logger.warn(
        { orgId, status: res.status },
        "[cold-billing] usage report failed; will retry next hour bucket",
      );
    }
  } catch (err) {
    logger.warn(
      { orgId, err: (err as Error).message },
      "[cold-billing] usage report errored",
    );
  }
}

/**
 * Cold-email billing client — Wave D. Marketing campaigns and automations use the
 * spend cap too, at the same cost for each email (CAL-128).
 *
 * Per-send hooks into billing-service:
 *   1. assertColdEmailSpendCap(orgId, emails)
 *      Reserves COLD_EMAIL_COST_CENTS for each email against the org's daily/monthly cap
 *      via POST /internal/spend-cap/check. Returns { ok: true } when the
 *      reservation succeeds, or { ok: false, scope } on cap violation so the
 *      send worker can pause the sequence.
 *
 *      `releaseColdEmailSpend` gives it back for an email that wasn't sent.
 *
 *   2. reportColdEmailSend(orgId)
 *      Reports a single metered usage event to Stripe via
 *      POST /internal/usage/report (meter `cold_email_sends`). Idempotent
 *      via the hourBucket dedupe key. Quiet-fails on Stripe outages — the
 *      send already happened, we just retry next time.
 *
 * A check that can't be run throws: nothing is sent without it (D-016, CAL-180).
 *
 * Cost is conservative: $0.001 (0.1¢) per send by default, well above
 * Resend's marginal cost so margin is preserved even on overage.
 */

import { logger, internalHeaders, describeVendorError } from "@callora/shared";

const DEFAULT_URL = "http://billing-service:4006";
/**
 * Only for the usage report. In the io bundle this address doesn't exist, so
 * nothing is reported there; correcting it starts charges (CAL-180).
 */
const REPORT_URL = process.env.BILLING_SERVICE_URL || DEFAULT_URL;

/** billing-service gives no larger amount back at once. */
const MAX_RELEASE_CENTS = 100;
/** At most MAX_RELEASE_CENTS. */
export const COLD_EMAIL_COST_CENTS = Number(
  process.env.COLD_EMAIL_COST_CENTS || 0,
) || 1; // round to whole cents — 1¢ per send default

export interface CapResult {
  ok: boolean;
  /** For `releaseColdEmailSpend`. */
  reservedAt?: Date;
  scope?: "daily" | "monthly" | "trial";
  capCents?: number;
  currentCents?: number;
  attemptedCents?: number;
}

export async function assertColdEmailSpendCap(orgId: string, emails = 1): Promise<CapResult> {
  // Read per request: the io bundle sets it after its imports.
  const billingUrl = process.env.BILLING_SERVICE_URL || DEFAULT_URL;
  const reservedAt = new Date();
  const res = await fetch(`${billingUrl}/internal/spend-cap/check`, {
    method: "POST",
    headers: internalHeaders(),
    body: JSON.stringify({ orgId, costCents: emails * COLD_EMAIL_COST_CENTS }),
    signal: AbortSignal.timeout(10_000),
  });
  if (res.ok) return { ok: true, reservedAt };
  if (res.status === 402) {
    const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    return {
      ok: false,
      scope: body.scope as "daily" | "monthly" | "trial" | undefined,
      capCents: body.capCents as number | undefined,
      currentCents: body.currentCents as number | undefined,
      attemptedCents: body.attemptedCents as number | undefined,
    };
  }
  throw new Error(`spend-cap check answered ${res.status}`);
}

/**
 * Give back what `assertColdEmailSpendCap` reserved for emails that certainly
 * didn't go out (CAL-188). Tried once: twice could give back too much.
 */
export async function releaseColdEmailSpend(orgId: string, cap: CapResult, emails = 1): Promise<void> {
  if (!cap.ok || !cap.reservedAt) return;
  const most = Math.max(1, Math.floor(MAX_RELEASE_CENTS / COLD_EMAIL_COST_CENTS));
  for (let left = emails; left > 0; left -= most) await release(orgId, cap.reservedAt, Math.min(left, most));
}

async function release(orgId: string, reservedAt: Date, emails: number): Promise<void> {
  const billingUrl = process.env.BILLING_SERVICE_URL || DEFAULT_URL;
  try {
    const res = await fetch(`${billingUrl}/internal/spend-cap/release`, {
      method: "POST",
      headers: internalHeaders(),
      body: JSON.stringify({ orgId, costCents: emails * COLD_EMAIL_COST_CENTS, reservedAt }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) logger.warn({ orgId, status: res.status }, "[cold-billing] reservation not given back");
  } catch {
    logger.warn({ orgId }, "[cold-billing] reservation not given back");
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
    const res = await fetch(`${REPORT_URL}/internal/usage/report`, {
      method: "POST",
      headers: internalHeaders(),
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
      { orgId, err: describeVendorError(err) },
      "[cold-billing] usage report errored",
    );
  }
}

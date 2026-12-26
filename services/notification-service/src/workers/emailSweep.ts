/**
 * CAL-169 — every minute: email claims nobody settled become unknown, and the
 * rows of unknown sends say so. While marketing email is off, it also stops what
 * is stored as running (lib/marketingReset.ts). It sends nothing.
 *
 * A plain timer like campaign-service's sweep, not a BullMQ repeat job: those
 * vanish with Redis. It works for all organisations.
 */
import { expireClaims, prisma, reportError, stopping } from "@callora/shared";
import { stopMarketingWhileOff } from "../lib/marketingReset.js";

const INTERVAL_MS = 60_000;
/** Must exceed the vendor timeout. */
const CLAIM_EXPIRY_MS = 120_000;

const report = (err: unknown) => reportError("job", "notification-service", err);

/**
 * A send whose process died, or whose result wasn't saved, still says QUEUED.
 * Joined in the database: after an outage there can be 100,000 of them.
 */
async function markUnknownSends(): Promise<void> {
  await prisma.$executeRaw`
    UPDATE "ColdSend" s SET "status" = 'UNKNOWN'
    FROM "ContactAttempt" a
    WHERE a."channel" = 'EMAIL' AND a."state" = 'UNKNOWN'
      AND a."claimedAt" >= (now() AT TIME ZONE 'UTC') - interval '7 days'
      AND s."id" = a."recipientId" AND s."organizationId" = a."organizationId" AND s."status" = 'QUEUED'`;
  await prisma.$executeRaw`
    UPDATE "EmailSend" s SET "status" = 'UNKNOWN'
    FROM "ContactAttempt" a
    WHERE a."channel" = 'EMAIL' AND a."state" = 'UNKNOWN'
      AND a."claimedAt" >= (now() AT TIME ZONE 'UTC') - interval '7 days'
      AND s."id" = a."recipientId" AND s."organizationId" = a."organizationId" AND s."status" = 'QUEUED'`;
}

export async function emailSweep(): Promise<void> {
  // Each part runs even if another fails. `core` expires claims too; both may.
  await expireClaims(CLAIM_EXPIRY_MS).catch(report);
  await markUnknownSends().catch(report);
  await stopMarketingWhileOff().catch(report);
}

export function startEmailSweep(): void {
  let busy = false;
  const timer = setInterval(() => {
    if (busy || stopping.aborted) return;
    busy = true;
    void emailSweep().finally(() => (busy = false));
  }, INTERVAL_MS);
  timer.unref();
  stopping.addEventListener("abort", () => clearInterval(timer), { once: true });
}

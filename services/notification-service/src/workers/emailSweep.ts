/**
 * CAL-169 — every minute: email claims nobody settled become unknown, and the
 * rows of unknown sends say so. It sends nothing.
 *
 * A plain timer like campaign-service's sweep, not a BullMQ repeat job: those
 * vanish with Redis. It works for all organisations.
 */
import { expireClaims, prisma, reportError, stopping } from "@callora/shared";

const INTERVAL_MS = 60_000;
/** Must exceed the vendor timeout. */
const CLAIM_EXPIRY_MS = 120_000;
/** Older unknown attempts have had their rows marked. */
const LOOKBACK_MS = 7 * 24 * 60 * 60 * 1000;

const report = (err: unknown) => reportError("job", "notification-service", err);

/** A send whose process died, or whose result wasn't saved, still says QUEUED. */
async function markUnknownSends(): Promise<void> {
  const attempts: Array<{ recipientId: string | null; organizationId: string }> =
    await prisma.contactAttempt.findMany({
      where: { channel: "EMAIL", state: "UNKNOWN", claimedAt: { gte: new Date(Date.now() - LOOKBACK_MS) } },
      select: { recipientId: true, organizationId: true },
    });
  const rows = new Map<string, string[]>();
  for (const { recipientId, organizationId } of attempts) {
    if (!recipientId) continue;
    const ids = rows.get(organizationId);
    if (ids) ids.push(recipientId);
    else rows.set(organizationId, [recipientId]);
  }
  for (const [organizationId, ids] of rows) {
    const where = { id: { in: ids }, organizationId, status: "QUEUED" as const };
    await prisma.coldSend.updateMany({ where, data: { status: "UNKNOWN" } });
    await prisma.emailSend.updateMany({ where, data: { status: "UNKNOWN" } });
  }
}

export async function emailSweep(): Promise<void> {
  // Each part runs even if the other fails. `core` expires claims too; both may.
  await expireClaims(CLAIM_EXPIRY_MS).catch(report);
  await markUnknownSends().catch(report);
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

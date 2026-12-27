import { prisma } from "@callora/shared";

/** Longer than all requests to Stripe of one change together. */
const LOCK = { maxWait: 5_000, timeout: 120_000 };

/**
 * One plan change at a time per organisation, across processes (CAL-205 review 1).
 * Null if another one is running: it isn't waited for, as its result would make
 * the offer on the customer's screen wrong. `work` doesn't use the transaction,
 * which only holds the lock.
 */
export async function withPlanLock<T>(organizationId: string, work: () => Promise<T>): Promise<T | null> {
  return prisma.$transaction(async (tx: Pick<typeof prisma, "$queryRaw">) => {
    const [row] = await tx.$queryRaw<{ locked: boolean }[]>`
      SELECT pg_try_advisory_xact_lock(hashtext(${`plan-change:${organizationId}`})) AS locked`;
    return row?.locked ? work() : null;
  }, LOCK);
}

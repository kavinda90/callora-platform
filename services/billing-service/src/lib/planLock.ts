import { prisma, logger } from "@callora/shared";

/** Longer than all requests to Stripe of one change together. */
const LOCK = { maxWait: 5_000, timeout: 120_000 };
/** Each holds a database connection while Stripe answers, and the pool is shared with calls and webhooks. */
const MAX_HELD = 2;
let held = 0;

/**
 * One plan change at a time per organisation, across processes (CAL-205 review 1).
 * Null if another one is running, or too many of other organisations: it isn't
 * waited for, as its result would make the offer on the customer's screen wrong.
 * `work` doesn't use the transaction, which only holds the lock.
 */
export async function withPlanLock<T>(organizationId: string, work: () => Promise<T>): Promise<T | null> {
  if (held >= MAX_HELD) return null;
  held++;
  let done: { result: T } | null = null;
  try {
    await prisma.$transaction(async (tx: Pick<typeof prisma, "$queryRaw">) => {
      const [row] = await tx.$queryRaw<{ locked: boolean }[]>`
        SELECT pg_try_advisory_xact_lock(hashtext(${`plan-change:${organizationId}`})) AS locked`;
      if (row?.locked) done = { result: await work() };
    }, LOCK);
  } catch (err) {
    // Only letting go of the lock failed: the customer may have paid, so it is a success.
    if (!done) throw err;
    logger.error({ organizationId, err: (err as Error)?.name }, "[billing] plan lock not released cleanly");
  } finally {
    held--;
  }
  return (done as { result: T } | null)?.result ?? null;
}

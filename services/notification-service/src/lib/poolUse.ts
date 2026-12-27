/**
 * CAL-149 — the shared pool domains serve many customers, so what one customer's
 * emails do to them is counted for that customer. At the limit the pool is closed
 * to them, and nothing more is taken off a pool domain on their account. That is at
 * most 38 points in 30 days, of the 50 that put a domain into cooldown; a pool domain
 * gets more than that back in the time (`POOL_POINTS_BACK`).
 */
import { prisma } from "@callora/shared";

export const BOUNCE_POINTS = 2;
export const COMPLAINT_POINTS = 10;
export const POOL_LIMIT_POINTS = 30;
/** A day, unless Postmaster reports a problem. */
export const POOL_POINTS_BACK = 2;
const WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

type Db = Pick<Parameters<Parameters<typeof prisma.$transaction>[0]>[0], "coldSend">;

/** True if this customer's emails cost the pool too much in the last 30 days. */
export async function poolClosedTo(organizationId: string, db: Db = prisma, exceptSendId?: string): Promise<boolean> {
  const since = { gte: new Date(Date.now() - WINDOW_MS) };
  const inPool = {
    organizationId,
    sender: { domain: { organizationId: null } },
    ...(exceptSendId && { id: { not: exceptSendId } }),
  };
  // By date: a later click changes the status.
  const bounces = await db.coldSend.count({ where: { ...inPool, bouncedAt: since } });
  const complaints = await db.coldSend.count({ where: { ...inPool, complainedAt: since } });
  return bounces * BOUNCE_POINTS + complaints * COMPLAINT_POINTS >= POOL_LIMIT_POINTS;
}

/**
 * True if the pool is closed to this customer and they have no mailbox of their own
 * that will send again, so that their sequence is paused. One at its daily cap or in
 * cooldown is worth waiting for.
 */
export async function nothingLeftToSendFrom(organizationId: string): Promise<boolean> {
  const own = await prisma.coldEmailSender.findFirst({
    where: { status: "ACTIVE", domain: { organizationId, status: { in: ["WARMING", "ACTIVE", "COOLDOWN"] } } },
    select: { id: true },
  });
  return !own && (await poolClosedTo(organizationId));
}

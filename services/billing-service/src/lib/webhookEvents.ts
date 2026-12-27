import { prisma } from "@callora/shared";

/**
 * One `StripeWebhookEvent` row per event is the claim on it (CAL-026). Call these
 * only after the signature has been verified.
 */

/** After this long an unfinished claim belongs to a process that died. */
const STALE_CLAIM_MS = 10 * 60 * 1000;

export type EventClaim =
  | { outcome: "ours"; receivedAt: Date }
  | { outcome: "done" }
  | { outcome: "busy" };

export async function claimEvent(event: {
  id: string;
  type: string;
  livemode?: boolean;
}): Promise<EventClaim> {
  const receivedAt = new Date();
  const inserted = await prisma.stripeWebhookEvent.createMany({
    data: [{ id: event.id, type: event.type, livemode: event.livemode ?? false, receivedAt }],
    skipDuplicates: true,
  });
  if (inserted.count === 1) return { outcome: "ours", receivedAt };

  // One conditional update, so only one delivery can take over a dead claim.
  const taken = await prisma.stripeWebhookEvent.updateMany({
    where: {
      id: event.id,
      processedAt: null,
      receivedAt: { lt: new Date(receivedAt.getTime() - STALE_CLAIM_MS) },
    },
    data: { receivedAt },
  });
  if (taken.count === 1) return { outcome: "ours", receivedAt };

  const row = await prisma.stripeWebhookEvent.findUnique({
    where: { id: event.id },
    select: { processedAt: true },
  });
  return { outcome: row?.processedAt ? "done" : "busy" };
}

/**
 * `receivedAt` identifies our claim: a delivery that took over has another one, and
 * the answer is then false.
 */
export async function completeClaim(eventId: string, receivedAt: Date): Promise<boolean> {
  const { count } = await prisma.stripeWebhookEvent.updateMany({
    where: { id: eventId, receivedAt },
    data: { processedAt: new Date() },
  });
  return count === 1;
}

/** After a failure, so that Stripe's next delivery starts at once. */
export async function releaseClaim(eventId: string, receivedAt: Date): Promise<void> {
  await prisma.stripeWebhookEvent.deleteMany({
    where: { id: eventId, receivedAt, processedAt: null },
  });
}

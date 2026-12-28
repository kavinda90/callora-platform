import { prisma } from "@callora/shared";
import { cancelSubscription, stripeErrorForLog } from "./stripe.js";

// Stored by Stripe on a subscription we cancel here, so that a redelivery can
// still write the audit row if the first attempt failed after cancelling.
const LATE_CANCEL_COMMENT = "callora:organization-deleted";

/**
 * A payment, or a subscription event, for an organisation that is being deleted:
 * cancel that subscription and record it, so an operator can decide on a refund
 * (D-011). Throws on any failure, so the webhook answers 500 and Stripe delivers
 * the event again. The claim on the event is then removed (CAL-026), so a
 * redelivery is processed in full.
 */
export async function cancelLateSubscription(organizationId: string, subscriptionId?: string | null) {
  // `isOrgClosed` is also true for an unknown organisation. Never cancel for one:
  // the event may belong to another environment on the same Stripe account.
  const org = await prisma.organization.findUnique({
    where: { id: organizationId },
    select: { id: true },
  });
  if (!org) throw new Error(`unknown organization ${organizationId}`);
  if (!subscriptionId) return;

  let result;
  try {
    result = await cancelSubscription(subscriptionId, LATE_CANCEL_COMMENT);
  } catch (err) {
    console.error("[billing] late subscription cancel failed:", {
      organizationId,
      subscriptionId,
      ...stripeErrorForLog(err),
    });
    // A plain error: the handler logs what it catches.
    throw new Error("late subscription cancel failed");
  }
  if (!result.cancelledNow && result.comment !== LATE_CANCEL_COMMENT) return;

  const action = "GDPR_LATE_SUBSCRIPTION_CANCELLED";
  const recorded = await prisma.auditLog.findFirst({
    where: { organizationId, action, target: subscriptionId },
    select: { id: true },
  });
  if (recorded) return;
  // Not writeAudit: that swallows errors, and this row must not be lost.
  await prisma.auditLog.create({
    data: {
      actorType: "SYSTEM",
      actorId: "stripe",
      organizationId,
      action,
      target: subscriptionId,
    },
  });
}

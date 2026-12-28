import type Stripe from "stripe";
import { logger, prisma, reportError } from "@callora/shared";
import { syncSubscription } from "../lib/subscriptionSync.js";
import { cancelSubscription, listOpenSubscriptions, retrieveSubscription } from "./stripe.js";

/** As in campaign-service's trialExpiryWorker, which closes the account afterwards. */
const GRACE_DAYS = 14;
const COMMENT = "Cancelled by Callora: overdue for 14 days (CAL-125)";

/**
 * - `cancelled`: nothing at Stripe can charge the customer any more, so the account may be closed.
 * - `paid`, `paying`: Stripe has their money, or a first payment is still open. Don't close.
 * - `not_overdue`: not overdue for 14 days, being deleted, or unknown. Nothing was asked of Stripe.
 */
export type OverdueResult = "cancelled" | "paid" | "paying" | "not_overdue";

/** The customer's subscriptions that aren't over, the stored one included. */
async function openSubscriptions(
  organizationId: string,
  storedId: string | null,
  customerId: string | null,
): Promise<Stripe.Subscription[]> {
  const listed = customerId ? await listOpenSubscriptions(customerId) : [];
  const own = listed.filter((s) => s.id === storedId || (s.metadata?.organizationId ?? organizationId) === organizationId);
  if (storedId && !own.some((s) => s.id === storedId)) {
    try {
      own.push(await retrieveSubscription(storedId));
    } catch (err) {
      if ((err as { code?: unknown } | null)?.code !== "resource_missing") throw err;
    }
  }
  return own.filter((s) => s.status !== "canceled" && s.status !== "incomplete_expired");
}

/**
 * CAL-125, D-025: cancels at Stripe what a customer who is overdue for 14 days
 * still has there. Stripe is asked first, because its news of a payment can be
 * late or lost. Throws if anything fails, so that the account isn't closed while
 * Stripe goes on. Safe to repeat.
 */
export async function cancelOverdueSubscription(organizationId: string): Promise<OverdueResult> {
  const org = await prisma.organization.findUnique({
    where: { id: organizationId },
    select: {
      status: true,
      updatedAt: true,
      gdprDeletedAt: true,
      subscription: { select: { stripeSubscriptionId: true, stripeCustomerId: true } },
    },
  });
  const cutoff = Date.now() - GRACE_DAYS * 24 * 60 * 60_000;
  if (!org || org.gdprDeletedAt || org.status !== "PAST_DUE" || org.updatedAt.getTime() >= cutoff) return "not_overdue";

  const storedId = org.subscription?.stripeSubscriptionId ?? null;
  const open = await openSubscriptions(organizationId, storedId, org.subscription?.stripeCustomerId ?? null);

  const paid = open.find((s) => s.status === "active" || s.status === "trialing");
  if (paid) {
    logger.warn({ organizationId, subscriptionId: paid.id }, "[billing] overdue here but paid at Stripe: not closed");
    // Lets them in again, as the lost event would have.
    if (paid.id === storedId || paid.metadata?.organizationId === organizationId) {
      await syncSubscription(organizationId, paid.id, "none");
    }
    return "paid";
  }
  // Stripe ends an unfinished first payment by itself within a day.
  if (open.some((s) => s.status === "incomplete")) return "paying";

  for (const sub of open) {
    const { cancelledNow } = await cancelSubscription(sub.id, COMMENT);
    if (!cancelledNow) continue;
    try {
      await prisma.auditLog.create({
        data: { actorType: "SYSTEM", actorId: "billing-service", organizationId, action: "billing.subscription.cancelled_overdue", target: sub.id },
      });
    } catch (err) {
      // Stripe keeps the comment. The cancellation stands.
      reportError("job", "billing-service", err);
    }
  }
  return "cancelled";
}

import { logger, neverPaid, prisma, reportError } from "@callora/shared";
import { syncSubscription } from "../lib/subscriptionSync.js";
import { cancelLateSubscription } from "./lateCancel.js";
import { subscriptionsOf } from "./overdue.js";

/**
 * - `paid`: Stripe has a running subscription, and the account was opened with it.
 * - `paying`: a first payment is still open. Stripe ends it by itself within a day.
 * - `unpaid`: nothing.
 * - `not_trial`: not a free trial of ours, being deleted, or unknown. Nothing was asked of Stripe.
 */
export type TrialPayment = "paid" | "paying" | "unpaid" | "not_trial";

/**
 * CAL-076: looks for a trial's payment at Stripe, because the event about it can be
 * late or lost, and lets the customer in if there is one. Throws if that isn't
 * certain, so that nobody who has paid is paused. Safe to repeat.
 */
export async function findTrialPayment(organizationId: string): Promise<TrialPayment> {
  const org = await prisma.organization.findUnique({
    where: { id: organizationId },
    select: {
      status: true,
      gdprDeletedAt: true,
      subscription: { select: { status: true, stripeSubscriptionId: true, stripeCustomerId: true } },
      provisioning: { select: { stripeCustomerId: true } },
    },
  });
  const sub = org?.subscription;
  if (!org || !sub || org.gdprDeletedAt || !["TRIAL", "PAST_DUE"].includes(org.status) || !neverPaid(sub)) {
    return "not_trial";
  }

  // From the organisation's own rows, never from the request.
  const customers = [sub.stripeCustomerId, org.provisioning?.stripeCustomerId].filter((c): c is string => !!c);
  if (!customers.length && !sub.stripeSubscriptionId) return "unpaid";
  const found = await subscriptionsOf(organizationId, sub.stripeSubscriptionId, new Set(customers));

  const paid = found.find((s) => s.status === "active" || s.status === "trialing");
  if (paid) {
    if (paid.id === sub.stripeSubscriptionId || paid.metadata?.organizationId === organizationId) {
      const customer = typeof paid.customer === "string" ? paid.customer : paid.customer.id;
      await syncSubscription(organizationId, paid.id, "trial", customer);
    }
    const now = await prisma.organization.findUnique({ where: { id: organizationId }, select: { status: true, gdprDeletedAt: true } });
    if (now?.gdprDeletedAt) {
      // Marked while we waited for Stripe: the deletion may have looked before this one was there.
      await cancelLateSubscription(organizationId, paid.id);
      return "not_trial";
    }
    if (now?.status === "TRIAL" || now?.status === "PAST_DUE") {
      // Not one that our checkout made: only an operator can tell what it is for.
      logger.error({ organizationId, subscriptionId: paid.id }, "[billing] trial paid at Stripe but not opened here");
      reportError("job", "billing-service", new Error("a trial that has paid at Stripe was not opened"));
      return "paid";
    }
    await prisma.auditLog.create({
      data: { actorType: "SYSTEM", actorId: "billing-service", organizationId, action: "billing.trial.payment_found", target: paid.id },
    });
    return "paid";
  }
  return found.some((s) => s.status === "incomplete") ? "paying" : "unpaid";
}

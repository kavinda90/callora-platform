import type Stripe from "stripe";
import { logger, neverPaid, prisma, reportError } from "@callora/shared";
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

/** Null unless the customer is overdue for 14 days, and not being deleted. A paused trial owes nothing (CAL-076). */
async function readOverdue(organizationId: string) {
  const org = await prisma.organization.findUnique({
    where: { id: organizationId },
    select: {
      status: true,
      updatedAt: true,
      gdprDeletedAt: true,
      subscription: { select: { status: true, stripeSubscriptionId: true, stripeCustomerId: true } },
      provisioning: { select: { stripeCustomerId: true } },
    },
  });
  const cutoff = Date.now() - GRACE_DAYS * 24 * 60 * 60_000;
  const overdue = org && !org.gdprDeletedAt && org.status === "PAST_DUE" && org.updatedAt.getTime() < cutoff;
  return overdue && !(org.subscription && neverPaid(org.subscription)) ? org : null;
}

/** Everything the customer has at Stripe, the stored one last. It can be over; the others can't. */
export async function subscriptionsOf(
  organizationId: string,
  storedId: string | null,
  customerIds: Set<string>,
): Promise<Stripe.Subscription[]> {
  const found = new Map<string, Stripe.Subscription>();
  for (const customer of customerIds) {
    for (const sub of await listOpenSubscriptions(customer)) {
      if ((sub.metadata?.organizationId ?? organizationId) === organizationId) found.set(sub.id, sub);
    }
  }
  if (storedId) {
    // Throws if Stripe doesn't know it: with a wrong key, every customer would look finished.
    const stored = found.get(storedId) ?? (await retrieveSubscription(storedId));
    // Last, because Stripe's event for it closes the account. If another one fails, the job must see it again.
    found.delete(storedId);
    found.set(storedId, stored);
  }
  return [...found.values()];
}

/** One audit row for each subscription, however often the job runs. Never throws. */
async function record(organizationId: string, action: string, subscriptionId: string): Promise<void> {
  try {
    const recorded = await prisma.auditLog.findFirst({
      where: { organizationId, action, target: subscriptionId },
      select: { id: true },
    });
    if (recorded) return;
    await prisma.auditLog.create({
      data: { actorType: "SYSTEM", actorId: "billing-service", organizationId, action, target: subscriptionId },
    });
  } catch (err) {
    reportError("job", "billing-service", err);
  }
}

/** Takes over the paid state, as the lost event would have. An operator is told if that lets nobody in. */
async function letIn(organizationId: string, paid: Stripe.Subscription, storedId: string | null): Promise<void> {
  if (paid.id === storedId || paid.metadata?.organizationId === organizationId) {
    await syncSubscription(organizationId, paid.id, "none");
  }
  const org = await prisma.organization.findUnique({ where: { id: organizationId }, select: { status: true } });
  if (org?.status !== "PAST_DUE") return;
  await record(organizationId, "billing.overdue.paid_but_locked_out", paid.id);
  logger.error({ organizationId, subscriptionId: paid.id }, "[billing] paid at Stripe but still locked out here");
  reportError("job", "billing-service", new Error("a customer who has paid at Stripe is still locked out"));
}

/**
 * CAL-125, D-025: cancels at Stripe what a customer who is overdue for 14 days
 * still has there. Stripe is asked first, because its news of a payment can be
 * late or lost. Throws if anything fails, so that the account isn't closed while
 * Stripe goes on. Safe to repeat.
 */
export async function cancelOverdueSubscription(organizationId: string): Promise<OverdueResult> {
  const org = await readOverdue(organizationId);
  if (!org) return "not_overdue";

  const storedId = org.subscription?.stripeSubscriptionId ?? null;
  // A first checkout uses the top-up's customer, which only its event copies to the subscription.
  const customers = [org.subscription?.stripeCustomerId, org.provisioning?.stripeCustomerId];
  const subs = await subscriptionsOf(organizationId, storedId, new Set(customers.filter((c): c is string => !!c)));

  const paid = subs.find((s) => s.status === "active" || s.status === "trialing");
  if (paid) {
    await letIn(organizationId, paid, storedId);
    return "paid";
  }
  // Stripe ends an unfinished first payment by itself within a day.
  if (subs.some((s) => s.status === "incomplete")) return "paying";

  for (const sub of subs) {
    let comment = sub.cancellation_details?.comment;
    if (sub.status !== "canceled" && sub.status !== "incomplete_expired") {
      // An operator may have changed the account meanwhile.
      if (!(await readOverdue(organizationId))) return "not_overdue";
      ({ comment } = await cancelSubscription(sub.id, COMMENT));
    }
    // By its comment, so that one whose answer was lost is recorded too.
    if (comment === COMMENT) await record(organizationId, "billing.subscription.cancelled_overdue", sub.id);
  }
  return "cancelled";
}

import type Stripe from "stripe";
import { prisma, logger } from "@callora/shared";
import { retrieveSubscription, listOpenSubscriptions, clearMeterItemCacheForOrg } from "../services/stripe.js";

/**
 * Stripe doesn't deliver events in order (CAL-026), so what is stored comes from
 * the subscription as Stripe has it now, never from the content of the event.
 */

const MAX_ROUNDS = 4;

/**
 * What the event may do to the organisation's status:
 * `checkout`, a completed checkout; `trial`, the same, found by asking Stripe; `active`, a subscription event that itself
 * says active; `none`, anything else. Only `checkout` and `active` may set ACTIVE
 * on a cancelled organisation. None of them changes a suspended one.
 */
export type Activation = "checkout" | "trial" | "active" | "none";

export interface SyncResult {
  /** False if the customer is on another subscription and nothing was written. */
  kept: boolean;
  stripeStatus: Stripe.Subscription.Status;
  /** The one stored now, if `kept`: another than asked for if that one is over. */
  subscriptionId: string;
}

export function mapStripeStatus(s: string): "ACTIVE" | "TRIALING" | "PAST_DUE" | "CANCELED" | "INCOMPLETE" {
  switch (s) {
    case "active":
      return "ACTIVE";
    case "trialing":
      return "TRIALING";
    case "past_due":
    case "unpaid":
      return "PAST_DUE";
    case "canceled":
      return "CANCELED";
    default:
      return "INCOMPLETE";
  }
}

const bought = (activation: Activation) => activation === "checkout" || activation === "trial";

/** 0: over for good. 1: not paid for yet. 2: live. */
function liveness(sub: Stripe.Subscription | null): 0 | 1 | 2 {
  if (!sub || sub.status === "canceled" || sub.status === "incomplete_expired") return 0;
  return sub.status === "incomplete" ? 1 : 2;
}

interface Plan {
  id: string;
  tier: string;
  stripePriceId: string | null;
}

export const priceIds = (sub: Pick<Stripe.Subscription, "items">): string[] =>
  (sub.items?.data ?? []).map((item) => item.price.id);

const isPaid = (sub: Stripe.Subscription) => sub.status === "active" || sub.status === "trialing";

/**
 * The plan that was bought (CAL-204), or null to leave the stored one alone: an
 * operator may have given the customer another plan, and that must outlast the
 * monthly events.
 */
async function boughtPlan(organizationId: string, sub: Stripe.Subscription): Promise<Plan | null> {
  const prices = priceIds(sub);
  const plans = await prisma.plan.findMany({
    where: { stripePriceId: { in: prices } },
    select: { id: true, tier: true, stripePriceId: true },
  });
  if (plans.length === 1) return plans[0];
  logger.error(
    { organizationId, priceIds: prices, plans: plans.length },
    "[billing] subscription with the price of no plan, or of several; plan not changed"
  );
  return null;
}

/**
 * `pricesBefore`: those that the event says the subscription had until now, none
 * if it wasn't paid for. The plan was changed if its price isn't among them.
 */
export async function syncSubscription(
  organizationId: string,
  subscriptionId: string,
  activation: Activation,
  stripeCustomerId?: string,
  pricesBefore?: string[]
): Promise<SyncResult> {
  // Kept for the next rounds, which must then follow the price as well.
  let purchase = bought(activation);
  for (let round = 0; round < MAX_ROUNDS; round++) {
    const sub = await retrieveSubscription(subscriptionId);
    const row = await prisma.subscription.findUnique({
      where: { organizationId },
      select: { stripeSubscriptionId: true, stripeCustomerId: true, planId: true },
    });
    if (!row) throw new Error(`no subscription row for organization ${organizationId}`);
    const storedId = row.stripeSubscriptionId;
    if (storedId && storedId !== sub.id && !(await replacesStored(organizationId, sub, storedId))) {
      return { kept: false, stripeStatus: sub.status, subscriptionId: sub.id };
    }
    // Not stored until the checkout event arrives.
    const customer = row.stripeCustomerId ?? (typeof sub.customer === "string" ? sub.customer : sub.customer?.id);
    if (storedId === sub.id && liveness(sub) === 0 && customer) {
      // The customer may still pay for another one, and must not be cut off (CAL-108).
      // Only one of this organisation: the events of any other don't reach it.
      const others = (await listOpenSubscriptions(customer)).filter(
        (o) => o.id !== sub.id && liveness(o) === 2 && o.metadata?.organizationId === organizationId
      );
      const [other] = others.sort((a, b) => Number(isPaid(b)) - Number(isPaid(a)) || b.created - a.created);
      const switched = other && (await syncSubscription(organizationId, other.id, "none"));
      if (switched?.kept) return switched;
    }

    purchase ||= storedId !== sub.id;
    const plan = (purchase || pricesBefore) && liveness(sub) === 2 ? await boughtPlan(organizationId, sub) : null;
    purchase ||= !!plan && !pricesBefore?.includes(plan.stripePriceId ?? "");
    const change = purchase && plan && plan.id !== row.planId ? { from: row.planId, to: plan } : null;
    if (!(await save(organizationId, storedId, sub, activation, stripeCustomerId, change))) continue;
    if (storedId !== sub.id) clearMeterItemCacheForOrg(organizationId);

    // A slower handler may just have written over newer state: look once more.
    const after = await retrieveSubscription(subscriptionId);
    if (
      after.status === sub.status &&
      after.current_period_end === sub.current_period_end &&
      priceIds(after).join() === priceIds(sub).join()
    ) {
      return { kept: true, stripeStatus: after.status, subscriptionId: sub.id };
    }
  }
  throw new Error(`subscription of organization ${organizationId} did not settle`);
}

/** Whether the event's subscription takes the place of the one we have stored. */
async function replacesStored(
  organizationId: string,
  sub: Stripe.Subscription,
  storedId: string
): Promise<boolean> {
  if (liveness(sub) === 0) return false;
  let stored: Stripe.Subscription | null = null;
  try {
    stored = await retrieveSubscription(storedId);
  } catch (err) {
    if ((err as { code?: unknown })?.code !== "resource_missing") throw err;
  }
  if (liveness(sub) === 2 && liveness(stored) === 2) {
    await recordTwoLive(organizationId, [storedId, sub.id]);
  }
  if (liveness(sub) !== liveness(stored)) return liveness(sub) > liveness(stored);
  return sub.created > (stored as Stripe.Subscription).created;
}

/** The customer pays twice: tell an operator, once for each pair. */
async function recordTwoLive(organizationId: string, subscriptionIds: string[]): Promise<void> {
  const action = "billing.two_live_subscriptions";
  const target = [...subscriptionIds].sort().join(",");
  const recorded = await prisma.auditLog.findFirst({
    where: { organizationId, action, target },
    select: { id: true },
  });
  if (recorded) return;
  // Errors are not swallowed: the event is then delivered again.
  await prisma.auditLog.create({
    data: { actorType: "SYSTEM", actorId: "stripe", organizationId, action, target },
  });
}

/**
 * Both tables in one transaction. False if another handler changed which
 * subscription, or plan, is stored since it was read.
 */
async function save(
  organizationId: string,
  storedId: string | null,
  sub: Stripe.Subscription,
  activation: Activation,
  stripeCustomerId: string | undefined,
  change: { from: string; to: Plan } | null
): Promise<boolean> {
  const status = mapStripeStatus(sub.status);
  const organization = { id: organizationId, gdprDeletedAt: null };
  return prisma.$transaction(async (tx: Pick<typeof prisma, "subscription" | "organization" | "auditLog">) => {
    const { count } = await tx.subscription.updateMany({
      where: { organizationId, stripeSubscriptionId: storedId, planId: change?.from },
      data: {
        status,
        stripeSubscriptionId: sub.id,
        stripeCustomerId,
        planId: change?.to.id,
        currentPeriodEnd: sub.current_period_end ? new Date(sub.current_period_end * 1000) : undefined,
      },
    });
    if (count === 0) return false;
    if (change) {
      await tx.auditLog.create({
        data: { actorType: "SYSTEM", actorId: "stripe", organizationId, action: "billing.plan.change", target: organizationId, metadata: { planTier: change.to.tier } },
      });
    }

    // No Stripe event changes the status of a SUSPENDED organisation: only an operator
    // lifts a suspension. The condition is part of the write, so that a suspension
    // saved meanwhile wins.
    const notSuspended = { ...organization, status: { not: "SUSPENDED" as const } };

    if (status === "ACTIVE" || (status === "TRIALING" && bought(activation))) {
      await tx.organization.updateMany({
        where:
          activation === "none" || activation === "trial" ? { ...organization, status: { in: ["TRIAL", "PAST_DUE"] } } : notSuspended,
        data: { status: "ACTIVE" },
      });
    } else if (status === "PAST_DUE") {
      // Never over SUSPENDED or CANCELED: PAST_DUE is let into more of the API.
      await tx.organization.updateMany({
        where: { ...organization, status: { in: ["ACTIVE", "TRIAL"] } },
        data: { status: "PAST_DUE" },
      });
    } else if (status === "CANCELED") {
      await tx.organization.updateMany({ where: notSuspended, data: { status: "CANCELED" } });
    }

    if (bought(activation) && liveness(sub) !== 0) {
      // The user has paid: onboarding continues with the AI caller. Not for someone who
      // finished it during the trial, or they would lose the dashboard (CAL-255).
      await tx.organization.updateMany({
        where: { ...organization, onboardingStep: { not: "complete" } },
        data: { onboardingStep: "setup_caller" },
      });
    }
    return true;
  });
}

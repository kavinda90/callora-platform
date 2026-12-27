/**
 * CAL-207 — once a day, compare the plan each customer has with what they pay
 * Stripe for. It changes nothing: an operator may have given a plan on purpose.
 *
 * Each difference is an audit row of the organisation, written once for as long as
 * it stays the same.
 */
import type Stripe from "stripe";
import { prisma, logger } from "@callora/shared";
import { ensureStripe, stripeErrorForLog } from "../services/stripe.js";
import { mapStripeStatus, priceIds } from "../lib/subscriptionSync.js";

export const PLAN_MISMATCH = "billing.plan_mismatch";

/** Newer changes may still be on their way to us as an event. */
const SETTLE_S = 60 * 60;
const READ = { timeout: 20_000, maxNetworkRetries: 2 };
const LIVE = new Set<Stripe.Subscription.Status>(["active", "trialing", "past_due", "unpaid"]);

type Finding =
  | { kind: "other_plan"; has: string; pays: string }
  /** The price is that of no plan, or the prices of several. */
  | { kind: "unknown_price"; has: string; priceIds: string[] }
  /** Pays for a subscription that isn't the one we have stored. */
  | { kind: "subscription_not_stored" }
  /** We count it as running, Stripe doesn't. */
  | { kind: "not_running_at_stripe"; status: string };

interface Row {
  organizationId: string;
  stripeSubscriptionId: string | null;
  status: string;
  plan: { tier: string };
}
interface PricedPlan {
  tier: string;
  stripePriceId: string;
}

const SELECT = {
  organizationId: true,
  stripeSubscriptionId: true,
  status: true,
  plan: { select: { tier: true } },
} as const;

const findRow = (organizationId: string): Promise<Row | null> =>
  prisma.subscription.findUnique({ where: { organizationId }, select: SELECT });

/** What is wrong with a live subscription, given its organisation's row. */
function compare(sub: Stripe.Subscription, row: Row, plans: PricedPlan[]): Finding | null {
  if (row.stripeSubscriptionId !== sub.id) return { kind: "subscription_not_stored" };
  const prices = priceIds(sub);
  const paid = plans.filter((p) => prices.includes(p.stripePriceId));
  if (paid.length !== 1) return { kind: "unknown_price", has: row.plan.tier, priceIds: prices };
  return paid[0].tier === row.plan.tier ? null : { kind: "other_plan", has: row.plan.tier, pays: paid[0].tier };
}

/** True if this is news: the last row about this subscription said something else. */
async function record(organizationId: string, subscriptionId: string, finding: Finding): Promise<boolean> {
  const last = await prisma.auditLog.findFirst({
    where: { organizationId, action: PLAN_MISMATCH, target: subscriptionId },
    orderBy: { createdAt: "desc" },
    select: { metadata: true },
  });
  const before = (last?.metadata ?? {}) as Record<string, unknown>;
  // The database keeps the keys of a JSON value in its own order.
  if (Object.entries(finding).every(([key, value]) => JSON.stringify(before[key]) === JSON.stringify(value))) return false;
  await prisma.auditLog.create({
    data: {
      actorType: "SYSTEM",
      actorId: "billing-plan-report",
      organizationId,
      action: PLAN_MISMATCH,
      target: subscriptionId,
      metadata: { ...finding },
    },
  });
  return true;
}

async function compareAll(now: number): Promise<{ checked: number; different: number; added: number }> {
  const stripe = await ensureStripe();
  const plans: PricedPlan[] = await prisma.plan.findMany({ select: { tier: true, stripePriceId: true } });
  const result = { checked: 0, different: 0, added: 0 };
  const note = async (organizationId: string, subscriptionId: string, finding: Finding) => {
    result.different++;
    if (await record(organizationId, subscriptionId, finding)) result.added++;
  };

  const live = new Set<string>();
  // Without a status Stripe lists all that aren't cancelled.
  for await (const listed of stripe.subscriptions.list({ limit: 100 }, READ)) {
    if (!LIVE.has(listed.status)) continue;
    live.add(listed.id);
    const newest = Math.max(listed.created, listed.current_period_start);
    if (newest > now / 1000 - SETTLE_S) continue;
    const row: Row | null =
      (await prisma.subscription.findUnique({ where: { stripeSubscriptionId: listed.id }, select: SELECT })) ??
      (listed.metadata?.organizationId ? await findRow(listed.metadata.organizationId) : null);
    // Not one of ours, such as one made by hand for something else.
    if (!row) continue;
    result.checked++;
    if (!compare(listed, row, plans)) continue;

    // The list may be minutes old by now: look again before saying so.
    const [sub, current] = await Promise.all([
      stripe.subscriptions.retrieve(listed.id, {}, READ),
      findRow(row.organizationId),
    ]);
    const finding = current && LIVE.has(sub.status) ? compare(sub, current, plans) : null;
    if (finding) await note(row.organizationId, sub.id, finding);
  }

  const running = await prisma.subscription.findMany({
    where: { stripeSubscriptionId: { not: null }, status: { in: ["ACTIVE", "TRIALING", "PAST_DUE"] } },
    select: SELECT,
  });
  for (const { organizationId, stripeSubscriptionId: id } of running as Row[]) {
    if (!id || live.has(id)) continue;
    let status = "missing";
    try {
      status = (await stripe.subscriptions.retrieve(id, {}, READ)).status;
    } catch (err) {
      if ((err as { code?: unknown })?.code !== "resource_missing") throw err;
    }
    const current = await findRow(organizationId);
    // Changed meanwhile, or both say the same by now.
    if (current?.stripeSubscriptionId !== id || LIVE.has(status as Stripe.Subscription.Status)) continue;
    if (status !== "missing" && mapStripeStatus(status) === current.status) continue;
    await note(organizationId, id, { kind: "not_running_at_stripe", status });
  }
  return result;
}

export async function planReportWorker(now = Date.now()) {
  try {
    const result = await compareAll(now);
    logger[result.added ? "warn" : "info"](result, "[billing] plans compared with what customers pay");
    return result;
  } catch (err) {
    // Without Stripe's text: a failed job's reason is kept in Redis (CAL-092).
    logger.error({ err: stripeErrorForLog(err) }, "[billing] plan report failed");
    throw new Error("plan report failed");
  }
}

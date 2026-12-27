/**
 * CAL-207 — once a day, compare the plan each customer has with what they pay
 * Stripe for. It changes nothing: an operator may have given a plan on purpose.
 *
 * Each difference is an audit row of the organisation, written again only once it
 * has become another one, or after a month.
 */
import type Stripe from "stripe";
import { prisma, logger } from "@callora/shared";
import { ensureStripe, stripeErrorForLog } from "../services/stripe.js";
import { mapStripeStatus, priceIds } from "../lib/subscriptionSync.js";

export const PLAN_MISMATCH = "billing.plan_mismatch";

/** Newer changes may still be on their way to us as an event. */
const SETTLE_S = 60 * 60;
const READ = { timeout: 20_000, maxNetworkRetries: 2 };
const REPEAT_AFTER_MS = 30 * 24 * 60 * 60 * 1000;
const LIVE = new Set<string>(["active", "trialing", "past_due", "unpaid"]);

type Finding =
  | { kind: "other_plan"; has: string; pays: string }
  /** The price is that of no plan, or the prices of several. */
  | { kind: "unknown_price"; has: string; priceIds: string[] }
  /** Pays for a subscription that isn't the one we have stored. */
  | { kind: "subscription_not_stored" }
  /** Pays, and has no access. */
  | { kind: "pays_without_access"; status: string }
  | { kind: "deleted_customer_pays" }
  /** We count it as running, Stripe doesn't. */
  | { kind: "not_running_at_stripe"; status: string };

interface Row {
  organizationId: string;
  stripeSubscriptionId: string | null;
  status: string;
  plan: { tier: string };
  organization: { gdprDeletedAt: Date | null };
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
  organization: { select: { gdprDeletedAt: true } },
} as const;

type Unique = { organizationId: string } | { stripeSubscriptionId: string } | { stripeCustomerId: string };
const findRow = (where: Unique): Promise<Row | null> => prisma.subscription.findUnique({ where, select: SELECT });

/** The row of the customer who pays for it, or null if it isn't one of ours. */
async function rowOf(sub: Stripe.Subscription): Promise<Row | null> {
  const row = await findRow({ stripeSubscriptionId: sub.id });
  if (row) return row;
  const organizationId = sub.metadata?.organizationId;
  const customer = typeof sub.customer === "string" ? sub.customer : sub.customer?.id;
  return (
    (organizationId ? await findRow({ organizationId }) : null) ??
    (customer ? await findRow({ stripeCustomerId: customer }) : null)
  );
}

/** What is wrong with a live subscription, given its organisation's row. */
function compare(sub: Stripe.Subscription, row: Row, plans: PricedPlan[]): Finding | null {
  if (row.organization.gdprDeletedAt) return { kind: "deleted_customer_pays" };
  if (row.stripeSubscriptionId !== sub.id) return { kind: "subscription_not_stored" };
  if (row.status === "CANCELED" || row.status === "INCOMPLETE") return { kind: "pays_without_access", status: row.status };
  const prices = priceIds(sub).sort();
  const paid = plans.filter((p) => prices.includes(p.stripePriceId));
  if (paid.length !== 1) return { kind: "unknown_price", has: row.plan.tier, priceIds: prices };
  return paid[0].tier === row.plan.tier ? null : { kind: "other_plan", has: row.plan.tier, pays: paid[0].tier };
}

/** True if this is news: the last row about this subscription said something else, or is old. */
async function record(organizationId: string, subscriptionId: string, finding: Finding, now: number): Promise<boolean> {
  const last = await prisma.auditLog.findFirst({
    where: {
      organizationId,
      action: PLAN_MISMATCH,
      target: subscriptionId,
      createdAt: { gt: new Date(now - REPEAT_AFTER_MS) },
    },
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
    if (await record(organizationId, subscriptionId, finding, now)) result.added++;
  };

  const live = new Set<string>();
  // Without a status Stripe lists all that aren't cancelled.
  for await (const listed of stripe.subscriptions.list({ limit: 100 }, READ)) {
    if (!LIVE.has(listed.status)) continue;
    live.add(listed.id);
    const newest = Math.max(listed.created, listed.current_period_start);
    if (newest > now / 1000 - SETTLE_S) continue;
    const row = await rowOf(listed);
    if (!row) continue;
    result.checked++;
    if (!compare(listed, row, plans)) continue;

    // The list may be minutes old by now: look again before saying so.
    const [sub, current] = await Promise.all([
      stripe.subscriptions.retrieve(listed.id, {}, READ),
      findRow({ organizationId: row.organizationId }),
    ]);
    const finding = current && LIVE.has(sub.status) ? compare(sub, current, plans) : null;
    if (finding) await note(row.organizationId, sub.id, finding);
  }

  const running = await prisma.subscription.findMany({
    where: { stripeSubscriptionId: { not: null }, status: { in: ["ACTIVE", "TRIALING", "PAST_DUE"] } },
    select: SELECT,
  });
  // The key of another account, or of test mode: nobody would be found there.
  if (live.size === 0 && running.length > 1) throw new Error("Stripe has no live subscription");
  for (const { organizationId, stripeSubscriptionId: id } of running as Row[]) {
    if (!id || live.has(id)) continue;
    let status = "missing";
    try {
      status = (await stripe.subscriptions.retrieve(id, {}, READ)).status;
    } catch (err) {
      if ((err as { code?: unknown })?.code !== "resource_missing") throw err;
    }
    const current = await findRow({ organizationId });
    // Changed meanwhile, or both say the same by now.
    if (current?.stripeSubscriptionId !== id || LIVE.has(status)) continue;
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

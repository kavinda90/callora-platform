import type Stripe from "stripe";
import { prisma, logger, timeVendorCall } from "@callora/shared";
import { ensureStripe, stripeErrorForLog } from "./stripe.js";
import { syncSubscription } from "../lib/subscriptionSync.js";

/**
 * A subscriber changes plan (CAL-205). A higher plan charges the difference at
 * once and counts only when that is paid; a lower one starts with the next period.
 * Stripe's portal can't do this for a subscription that has metered prices.
 */

export const PAID_TIERS = ["STARTER", "PRO", "ENTERPRISE"] as const;
export type PaidTier = (typeof PAID_TIERS)[number];

/** A refusal with a text for the customer. */
export class PlanChangeRefused extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
  }
}

const READ = { timeout: 5_000, maxNetworkRetries: 1 };
/** How long a customer may look at a price before it has to be shown anew. */
const QUOTE_SECONDS = 15 * 60;

const isoTime = (seconds: number) => new Date(seconds * 1000).toISOString();
const now = () => Math.floor(Date.now() / 1000);
const idOf = (x: string | { id: string }) => (typeof x === "string" ? x : x.id);

interface PaidPlan {
  tier: string;
  name: string;
  stripePriceId: string;
}
const findPlans = (): Promise<PaidPlan[]> =>
  prisma.plan.findMany({
    where: { tier: { in: [...PAID_TIERS] } },
    select: { tier: true, name: true, stripePriceId: true },
  });

/** The organisation's subscription in Stripe, or null if it has none that runs. */
async function load(organizationId: string) {
  // The id comes from the organisation's own row, never from the request.
  const row = await prisma.subscription.findUnique({
    where: { organizationId },
    select: { stripeSubscriptionId: true },
  });
  if (!row?.stripeSubscriptionId) return null;
  const s = await ensureStripe();
  const [sub, plans] = await Promise.all([
    s.subscriptions.retrieve(row.stripeSubscriptionId, { expand: ["schedule"] }, READ),
    findPlans(),
  ]);
  if (sub.status !== "active") return null;
  const planOf = (priceId: string) => plans.find((p) => p.stripePriceId === priceId);
  const items = sub.items.data.filter((i) => planOf(i.price.id));
  if (items.length !== 1) {
    logger.error({ organizationId, plans: items.length }, "[billing] subscription without exactly one plan");
    return null;
  }
  const schedule = sub.schedule as Stripe.SubscriptionSchedule | null;
  // After a change has started, its schedule stays for one more period without a next phase.
  const next = schedule?.phases.find((p) => p.start_date > now());
  return { s, sub, item: items[0], plan: planOf(items[0].price.id)!, plans, planOf, schedule, next };
}
type Loaded = NonNullable<Awaited<ReturnType<typeof load>>>;

/** The plan's price, if the subscription can move to it without a new billing date. */
async function priceFor({ s, item }: Loaded, stripePriceId: string): Promise<Stripe.Price | null> {
  let price: Stripe.Price;
  try {
    price = await s.prices.retrieve(stripePriceId, {}, READ);
  } catch (err) {
    if ((err as { code?: unknown })?.code === "resource_missing") return null;
    throw err;
  }
  const [a, b] = [price.recurring, item.price.recurring];
  const fits =
    price.active &&
    price.unit_amount !== null &&
    price.currency === item.price.currency &&
    a?.interval === b?.interval &&
    a?.interval_count === b?.interval_count;
  return fits ? price : null;
}

const kindOf = (from: Stripe.Price, to: Stripe.Price) =>
  (to.unit_amount ?? 0) > (from.unit_amount ?? 0) ? ("upgrade" as const) : ("downgrade" as const);

export async function getPlanStatus(organizationId: string) {
  const loaded = await load(organizationId);
  if (!loaded) return { current: null };
  const { sub, item, plan, plans, planOf, next } = loaded;
  const others = plans.filter((p) => p !== plan);
  const prices = await Promise.all(others.map((p) => priceFor(loaded, p.stripePriceId)));
  const nextPlan = next?.items.map((i) => planOf(idOf(i.price))).find(Boolean);
  const cancelsAt = sub.cancel_at ?? (sub.cancel_at_period_end ? sub.current_period_end : null);
  return {
    current: { tier: plan.tier, name: plan.name, amount: item.price.unit_amount, currency: item.price.currency },
    interval: item.price.recurring?.interval ?? "month",
    periodEnd: isoTime(sub.current_period_end),
    cancelsAt: cancelsAt ? isoTime(cancelsAt) : null,
    scheduled: next ? { name: nextPlan?.name ?? null, at: isoTime(next.start_date) } : null,
    options: others.flatMap((p, i) => {
      const price = prices[i];
      return price ? [{ tier: p.tier, name: p.name, amount: price.unit_amount, kind: kindOf(item.price, price) }] : [];
    }),
  };
}

async function loadChange(organizationId: string, tier: PaidTier) {
  const loaded = await load(organizationId);
  if (!loaded) throw new PlanChangeRefused(409, "no_subscription", "You have no paid subscription to change.");
  if (loaded.next) {
    throw new PlanChangeRefused(409, "change_scheduled", "A plan change is already scheduled. Keep your current plan first, then choose again.");
  }
  if (loaded.sub.cancel_at || loaded.sub.cancel_at_period_end) {
    throw new PlanChangeRefused(409, "cancelling", "Your subscription is set to end. Renew it in the customer portal first.");
  }
  const target = loaded.plans.find((p) => p.tier === tier);
  if (target === loaded.plan) throw new PlanChangeRefused(409, "same_plan", "You already have this plan.");
  const price = target && (await priceFor(loaded, target.stripePriceId));
  if (!target || !price) {
    throw new PlanChangeRefused(409, "unavailable", "This plan isn't available for your subscription. Please contact us.");
  }
  return { ...loaded, target, price, kind: kindOf(loaded.item.price, price) };
}

/** What Stripe would charge now: the difference, and with metered prices the usage until now. */
async function amountDue({ s, sub, item, price }: Awaited<ReturnType<typeof loadChange>>, prorationDate: number) {
  const invoice = await s.invoices.createPreview(
    {
      customer: idOf(sub.customer),
      subscription: sub.id,
      subscription_details: {
        items: [{ id: item.id, price: price.id }],
        proration_behavior: "always_invoice",
        proration_date: prorationDate,
      },
    },
    READ
  );
  return { amountDue: invoice.amount_due, currency: invoice.currency };
}

export async function previewPlanChange(organizationId: string, tier: PaidTier) {
  const change = await loadChange(organizationId, tier);
  const base = { kind: change.kind, tier, name: change.target.name, newAmount: change.price.unit_amount, periodEnd: isoTime(change.sub.current_period_end) };
  if (change.kind === "downgrade") return { ...base, currency: change.price.currency };
  const prorationDate = now();
  return { ...base, prorationDate, ...(await amountDue(change, prorationDate)) };
}

export type Confirmed =
  | { kind: "downgrade" }
  | { kind: "upgrade"; prorationDate: number; amountDue: number };

/** `confirmed` is what the customer was shown: never more is charged, nor anything else done. */
export async function changePlan(organizationId: string, tier: PaidTier, confirmed: Confirmed) {
  const change = await loadChange(organizationId, tier);
  const outdated = () =>
    new PlanChangeRefused(409, "quote_changed", "The price has changed since it was shown. Please look at it again.");
  if (confirmed.kind !== change.kind) throw outdated();
  if (confirmed.kind === "upgrade") {
    const age = now() - confirmed.prorationDate;
    if (age < 0 || age > QUOTE_SECONDS) throw outdated();
    if ((await amountDue(change, confirmed.prorationDate)).amountDue !== confirmed.amountDue) throw outdated();
  }
  // One that has done its work would overwrite this change, or refuse a new schedule.
  if (change.schedule) await change.s.subscriptionSchedules.release(change.schedule.id);

  if (confirmed.kind === "downgrade") await scheduleChange(change);
  else await upgrade(organizationId, change, confirmed);
  return { kind: change.kind, name: change.target.name, periodEnd: isoTime(change.sub.current_period_end) };
}

type Change = Awaited<ReturnType<typeof loadChange>>;

async function upgrade(organizationId: string, { s, sub, item, price }: Change, quote: { prorationDate: number; amountDue: number }) {
  const updated = await timeVendorCall("stripe", "subscriptions.update", () =>
    s.subscriptions.update(
      sub.id,
      {
        items: [{ id: item.id, price: price.id }],
        proration_behavior: "always_invoice",
        proration_date: quote.prorationDate,
        // The subscription keeps the old price unless the payment succeeds.
        payment_behavior: "pending_if_incomplete",
      },
      // A second click on the same offer is the same request.
      { idempotencyKey: `plan-change:${sub.id}:${item.price.id}:${price.id}:${quote.prorationDate}:${quote.amountDue}` }
    )
  );
  if (updated.pending_update && !(await withdraw(s, updated, price.id))) {
    throw new PlanChangeRefused(
      402,
      "payment_failed",
      "The payment didn't go through, so your plan hasn't changed. Your bank may have declined it or want to confirm it. Try another card in the customer portal."
    );
  }
  try {
    await syncSubscription(organizationId, sub.id, "none", undefined, [item.price.id]);
  } catch (err) {
    // Paid. Stripe's event stores the plan as well.
    logger.error({ organizationId, err: stripeErrorForLog(err) }, "[billing] plan change paid but not stored yet");
  }
}

/** Takes back an upgrade that wasn't paid, or it could be charged hours later. True if it was paid after all. */
async function withdraw(s: Stripe, updated: Stripe.Subscription, priceId: string): Promise<boolean> {
  try {
    if (updated.latest_invoice) await s.invoices.voidInvoice(idOf(updated.latest_invoice));
    return false;
  } catch (err) {
    const sub = await s.subscriptions.retrieve(updated.id, {}, READ);
    if (sub.items.data.some((i) => i.price.id === priceId)) return true;
    if (!sub.pending_update) return false;
    logger.error({ subscriptionId: sub.id, err: stripeErrorForLog(err) }, "[billing] unpaid plan change not withdrawn");
    throw new PlanChangeRefused(502, "payment_pending", "Your payment is still being processed. Please check your plan again in a few minutes before you retry.");
  }
}

async function scheduleChange({ s, sub, item, price }: Change) {
  const schedule = await s.subscriptionSchedules.create({ from_subscription: sub.id });
  try {
    const phase = schedule.phases[0];
    // Stripe drops whatever isn't sent again.
    const kept = {
      discounts: phase.discounts.map((d) =>
        d.discount
          ? { discount: idOf(d.discount) }
          : d.promotion_code
            ? { promotion_code: idOf(d.promotion_code) }
            : { coupon: idOf(d.coupon!) }
      ),
      default_tax_rates: phase.default_tax_rates?.map((t) => t.id),
      automatic_tax: phase.automatic_tax && { enabled: phase.automatic_tax.enabled },
    };
    const items = (planPrice: string) =>
      sub.items.data.map((i) => ({
        price: i.id === item.id ? planPrice : i.price.id,
        // Metered prices have none.
        quantity: i.price.recurring?.usage_type === "metered" ? undefined : i.quantity,
      }));
    await s.subscriptionSchedules.update(schedule.id, {
      end_behavior: "release",
      phases: [
        { ...kept, items: items(item.price.id), start_date: phase.start_date, end_date: phase.end_date },
        { ...kept, items: items(price.id), iterations: 1, proration_behavior: "none" },
      ],
    });
  } catch (err) {
    await s.subscriptionSchedules.release(schedule.id).catch((releaseErr: unknown) =>
      logger.error({ subscriptionId: sub.id, err: stripeErrorForLog(releaseErr) }, "[billing] empty schedule not released")
    );
    throw err;
  }
}

/** Undoes a lower plan that hasn't started. */
export async function keepPlan(organizationId: string) {
  const loaded = await load(organizationId);
  if (!loaded?.schedule || !loaded.next) {
    throw new PlanChangeRefused(409, "nothing_scheduled", "No plan change is scheduled.");
  }
  await loaded.s.subscriptionSchedules.release(loaded.schedule.id);
}

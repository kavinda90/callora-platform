import Stripe from "stripe";
import { getServiceSecret } from "../config.js";
import { timeVendorCall, logger, isOrgClosed, describeVendorError } from "@callora/shared";

let current: { key: string; client: Stripe } | null = null;

/**
 * The Stripe client for the platform-owned key. The key is read each time
 * (getServiceSecret caches it for 60 seconds), so a failed read is retried and a
 * rotation takes effect without a restart. The client is reused while the key is
 * the same (CAL-073).
 */
export async function getStripe(): Promise<Stripe> {
  let key = "";
  try {
    key = await getServiceSecret("STRIPE_SECRET_KEY");
  } catch (err) {
    logger.error({ err: describeVendorError(err) }, "[billing] failed to load STRIPE_SECRET_KEY");
  }
  if (!key) throw new Error("Stripe not configured: STRIPE_SECRET_KEY unavailable");
  if (current?.key !== key) {
    current = { key, client: new Stripe(key, { apiVersion: "2024-06-20" as any }) };
  }
  return current.client;
}

export async function ensureStripe(): Promise<Stripe> {
  return getStripe();
}

/**
 * What may be logged about a failed Stripe request. The error object and message
 * can hold part of the platform key, the cardholder's name and email, and the
 * payment's client secret (CAL-073).
 */
export function stripeErrorForLog(err: unknown): Record<string, unknown> {
  const e = (err ?? {}) as Record<string, unknown>;
  return { name: e.name, type: e.type, code: e.code, statusCode: e.statusCode, requestId: e.requestId };
}

/**
 * For a failed request whose error would otherwise leave this module: log it and
 * return one without Stripe's text, which could reach Sentry or, as a failed
 * job's reason, Redis (CAL-092).
 */
function failedStripeRequest(reason: string, err: unknown): Error {
  const facts = stripeErrorForLog(err);
  logger.error({ err: facts }, `[billing] ${reason}`);
  const { type, code, statusCode, requestId } = facts;
  const detail = [type, code, statusCode].filter((v) => v !== undefined).join(", ");
  return Object.assign(new Error(`${reason}${detail ? ` (${detail})` : ""}`), { type, code, statusCode, requestId });
}

/**
 * Text safe to show a customer. Stripe writes card errors for the cardholder;
 * its other messages can quote part of the platform key (CAL-073).
 */
export function publicStripeMessage(err: unknown): string {
  const e = err as { type?: unknown; message?: unknown } | null;
  if (e?.type === "StripeCardError" && typeof e.message === "string") return e.message;
  return "The payment provider could not process this request. Please try again.";
}

/** Removes every saved card and other means of payment. Invoices and payments stay (D-033). */
export async function removePaymentMethods(stripeCustomerId: string): Promise<void> {
  const s = await ensureStripe();
  const gone = (err: unknown) => (err as { code?: unknown })?.code === "resource_missing";
  const ids: string[] = [];
  try {
    for await (const { id } of s.paymentMethods.list({ customer: stripeCustomerId, limit: 100 })) ids.push(id);
  } catch (err) {
    if (gone(err)) return;
    throw err;
  }
  for (const id of ids) {
    try {
      await timeVendorCall("stripe", "paymentMethods.detach", () => s.paymentMethods.detach(id));
    } catch (err) {
      if (!gone(err)) throw err;
    }
  }
}

/**
 * Cancel a subscription of an organisation that is being deleted (CAL-070).
 * Safe to repeat: if Stripe rejects the request, the subscription is looked up,
 * and one that is already over or that Stripe doesn't have counts as done.
 * Anything else throws. `comment` is stored on the subscription by Stripe.
 */
export async function cancelSubscription(
  stripeSubscriptionId: string,
  comment?: string
): Promise<{ cancelledNow: boolean; comment: string | null }> {
  const s = await ensureStripe();
  try {
    await timeVendorCall("stripe", "subscriptions.cancel", () =>
      s.subscriptions.cancel(
        stripeSubscriptionId,
        comment ? { cancellation_details: { comment } } : {}
      )
    );
    return { cancelledNow: true, comment: comment ?? null };
  } catch (err) {
    let sub: Stripe.Subscription;
    try {
      sub = await s.subscriptions.retrieve(stripeSubscriptionId);
    } catch (lookupErr) {
      if ((lookupErr as { code?: unknown })?.code === "resource_missing") {
        return { cancelledNow: false, comment: null };
      }
      throw lookupErr;
    }
    if (sub.status !== "canceled" && sub.status !== "incomplete_expired") throw err;
    return { cancelledNow: false, comment: sub.cancellation_details?.comment ?? null };
  }
}

/** For the webhook's reads: Stripe waits 30 seconds for our answer (CAL-026). */
const WEBHOOK_READ = { timeout: 10_000, maxNetworkRetries: 1 };

export async function retrieveSubscription(id: string): Promise<Stripe.Subscription> {
  const s = await ensureStripe();
  return timeVendorCall("stripe", "subscriptions.retrieve", () =>
    s.subscriptions.retrieve(id, {}, WEBHOOK_READ)
  );
}

export async function retrieveInvoice(id: string): Promise<Stripe.Invoice> {
  const s = await ensureStripe();
  return timeVendorCall("stripe", "invoices.retrieve", () =>
    s.invoices.retrieve(id, {}, WEBHOOK_READ)
  );
}

/** Every subscription of a customer that isn't cancelled, whatever we have stored. */
export async function listOpenSubscriptions(stripeCustomerId: string): Promise<Stripe.Subscription[]> {
  const s = await ensureStripe();
  try {
    const subs: Stripe.Subscription[] = [];
    for await (const sub of s.subscriptions.list({ customer: stripeCustomerId, limit: 100 }, WEBHOOK_READ)) {
      subs.push(sub);
    }
    return subs;
  } catch (err) {
    if ((err as { code?: unknown })?.code === "resource_missing") return [];
    throw err;
  }
}

/** For the blocked screen's read: the frontend gives up after 15 seconds. */
const OWED_READ = { timeout: 5_000, maxNetworkRetries: 1 };

export interface UnpaidInvoice {
  id: string;
  number: string | null;
  status: string | null;
  /** In the currency's smallest unit. */
  amountRemaining: number;
  currency: string;
  createdAt: string;
  dueAt: string | null;
  /** Opens a payment page without a login: for admins only, and never logged. */
  payUrl: string | null;
}

const isoTime = (seconds: number) => new Date(seconds * 1000).toISOString();

/**
 * A customer's open and uncollectible invoices with something left to pay: the
 * first 100 of each, and `hasMore` if Stripe has more. Any failure throws,
 * "no such customer" too, so that it never looks like nothing is owed.
 */
export async function listUnpaidInvoices(
  stripeCustomerId: string
): Promise<{ invoices: UnpaidInvoice[]; hasMore: boolean }> {
  const s = await ensureStripe();
  // Stripe filters on one status at a time.
  const pages = await Promise.all(
    (["open", "uncollectible"] as const).map((status) =>
      timeVendorCall("stripe", "invoices.list", () =>
        s.invoices.list({ customer: stripeCustomerId, status, limit: 100 }, OWED_READ)
      )
    )
  ).catch((err: unknown) => {
    throw failedStripeRequest("Stripe invoice list failed", err);
  });

  const invoices = pages
    .flatMap((page) => page.data)
    .filter((i) => i.amount_remaining > 0)
    .map((i) => ({
      id: i.id,
      number: i.number ?? null,
      status: i.status ?? null,
      amountRemaining: i.amount_remaining,
      currency: i.currency,
      createdAt: isoTime(i.created),
      dueAt: i.due_date ? isoTime(i.due_date) : null,
      payUrl: i.hosted_invoice_url ?? null,
    }));
  return { invoices, hasMore: pages.some((page) => page.has_more) };
}

/** A new customer, which the caller has to save. */
export async function createCustomer(organizationId: string, email: string): Promise<string> {
  const s = await ensureStripe();
  try {
    return (await s.customers.create({ email, metadata: { organizationId } })).id;
  } catch (err: unknown) {
    throw failedStripeRequest("Stripe customer failed", err);
  }
}

/** Paid for, or being paid for: another checkout would charge the customer twice. */
const RUNNING = new Set<string>(["active", "trialing", "past_due", "unpaid", "paused"]);

/** A customer's open checkout pages, the newest first. */
const openPages = async (s: Stripe, customer: string) =>
  (await s.checkout.sessions.list({ customer, status: "open", limit: 100 })).data
    .filter((session) => session.mode === "subscription")
    .sort((a, b) => b.created - a.created || b.id.localeCompare(a.id));

/** Closes pages. True if one of them has been paid. */
async function closePages(s: Stripe, pages: Stripe.Checkout.Session[]): Promise<boolean> {
  let paid = false;
  for (const { id } of pages) {
    try {
      await s.checkout.sessions.expire(id);
    } catch (err: unknown) {
      // Paid, or closed by another request, since we listed it.
      const { status } = await s.checkout.sessions.retrieve(id);
      if (status === "open") throw err;
      paid ||= status === "complete";
    }
  }
  return paid;
}

/**
 * A checkout page, or null if the customer has a subscription already (CAL-108).
 * One customer has one open page at a time, or two tabs could each be paid.
 */
export async function createCheckoutSession(params: {
  stripePriceId: string;
  organizationId: string;
  stripeCustomerId: string;
  successUrl: string;
  cancelUrl: string;
}): Promise<{ url: string | null } | null> {
  const s = await ensureStripe();
  const customer = params.stripeCustomerId;
  const subscribed = async () => (await listOpenSubscriptions(customer)).some((sub) => RUNNING.has(sub.status));
  try {
    // Pages first: one paid until then has its subscription on the list after it.
    if ((await closePages(s, await openPages(s, customer))) || (await subscribed())) return null;

    await timeVendorCall("stripe", "checkout.create", () => _doCreateCheckout(s, params));
    // Another request may have done the same meanwhile: both keep the newest page.
    // Or one of the pages was paid: then none may stay open.
    const [newest, ...older] = await openPages(s, customer);
    if ((await closePages(s, older)) || (await subscribed())) {
      if (newest) await closePages(s, [newest]);
      return null;
    }
    if (!newest) throw new Error("the new page was closed by another request");
    return newest;
  } catch (err: unknown) {
    throw failedStripeRequest("Stripe checkout failed", err);
  }
}

async function _doCreateCheckout(s: Stripe, params: {
  stripePriceId: string;
  organizationId: string;
  stripeCustomerId: string;
  successUrl: string;
  cancelUrl: string;
}) {
  const meterPrices = getMeteredPriceIds();
  const lineItems: Stripe.Checkout.SessionCreateParams.LineItem[] = [
    { price: params.stripePriceId, quantity: 1 },
  ];
  // Attach metered items if configured. Metered prices have no quantity.
  for (const meterPrice of [
    meterPrices.callMinutes,
    meterPrices.leadsQualified,
    meterPrices.numberRental,
    meterPrices.coldEmailSends,
  ]) {
    if (meterPrice) lineItems.push({ price: meterPrice });
  }
  return s.checkout.sessions.create(
    {
      mode: "subscription",
      line_items: lineItems,
      customer: params.stripeCustomerId,
      client_reference_id: params.organizationId,
      success_url: params.successUrl,
      cancel_url: params.cancelUrl,
      // Else Stripe charges visitors in their own currency plus a conversion fee, also for
      // later upgrades, while our pages show US dollars (D-027).
      adaptive_pricing: { enabled: false },
      metadata: { organizationId: params.organizationId },
      subscription_data: {
        metadata: { organizationId: params.organizationId },
      },
    }
    // No key of our own: it would bring back an expired or paid page for 24 hours.
  );
}

export async function createPortalSession(
  stripeCustomerId: string,
  returnUrl: string
) {
  const s = await ensureStripe();
  return timeVendorCall("stripe", "portal.create", () =>
    s.billingPortal.sessions.create({
      customer: stripeCustomerId,
      return_url: returnUrl,
    })
  ).catch((err: unknown) => {
    throw failedStripeRequest("Stripe portal failed", err);
  });
}

export async function verifyWebhook(rawBody: Buffer, signature: string) {
  const s = await ensureStripe();
  const secret = await getServiceSecret("STRIPE_WEBHOOK_SECRET");
  if (!secret) throw new Error("STRIPE_WEBHOOK_SECRET not set");
  return s.webhooks.constructEvent(rawBody, signature, secret);
}

// ---------- Metering ----------

export type MeterName =
  | "call_minutes"
  | "leads_qualified"
  | "number_rental"
  | "cold_email_sends"; // Wave D — per-send cold-email overage

export function getMeteredPriceIds() {
  return {
    callMinutes: process.env.STRIPE_METER_CALL_MINUTES || "",
    leadsQualified: process.env.STRIPE_METER_LEADS_QUALIFIED || "",
    numberRental: process.env.STRIPE_METER_NUMBER_RENTAL || "",
    coldEmailSends: process.env.STRIPE_METER_COLD_EMAIL_SENDS || "",
  };
}

function meterToPriceId(meter: MeterName): string {
  const m = getMeteredPriceIds();
  switch (meter) {
    case "call_minutes":
      return m.callMinutes;
    case "leads_qualified":
      return m.leadsQualified;
    case "number_rental":
      return m.numberRental;
    case "cold_email_sends":
      return m.coldEmailSends;
  }
}

/**
 * In-memory cache of the Stripe subscriptionItem id used for each
 * (org, meter) tuple. Populated lazily from the live Stripe subscription on
 * first use, and refreshed when subscription.updated fires.
 *
 * We deliberately keep this in memory (no schema migration) — the cache is
 * small (3 entries per org) and rebuilds in one Stripe API call after a
 * service restart.
 */
const meterItemCache = new Map<string, string>();

function cacheKey(orgId: string, meter: MeterName) {
  return `${orgId}::${meter}`;
}

export function setMeterItemCache(
  orgId: string,
  meter: MeterName,
  subscriptionItemId: string
) {
  meterItemCache.set(cacheKey(orgId, meter), subscriptionItemId);
}

export function clearMeterItemCacheForOrg(orgId: string) {
  for (const k of Array.from(meterItemCache.keys())) {
    if (k.startsWith(`${orgId}::`)) meterItemCache.delete(k);
  }
}

/**
 * Resolve (and cache) the Stripe subscriptionItem id for the given org+meter.
 * Returns null if the org has no Stripe subscription, or the subscription
 * doesn't include that meter.
 */
export async function resolveMeterItemId(
  orgId: string,
  stripeSubscriptionId: string,
  meter: MeterName
): Promise<string | null> {
  const cached = meterItemCache.get(cacheKey(orgId, meter));
  if (cached) return cached;

  const targetPrice = meterToPriceId(meter);
  if (!targetPrice) return null;

  const s = await ensureStripe();
  const sub = await s.subscriptions
    .retrieve(stripeSubscriptionId, { expand: ["items.data.price"] })
    .catch((err: unknown) => {
      throw failedStripeRequest("Stripe metered item lookup failed", err);
    });
  for (const item of sub.items.data) {
    const priceId = (item.price as Stripe.Price)?.id;
    if (priceId === targetPrice) {
      setMeterItemCache(orgId, meter, item.id);
      return item.id;
    }
  }
  return null;
}

/**
 * Ensure the live Stripe subscription has all configured metered items.
 * Idempotent — adds missing items, leaves existing ones alone.
 */
export async function ensureMeteredItems(stripeSubscriptionId: string, orgId: string) {
  const s = await ensureStripe();
  const sub = await s.subscriptions.retrieve(stripeSubscriptionId, {
    expand: ["items.data.price"],
  });
  const existing = new Set<string>();
  for (const item of sub.items.data) {
    const pid = (item.price as Stripe.Price)?.id;
    if (pid) existing.add(pid);
    // Pre-populate the meter cache for any meters already on the sub
    const meters = getMeteredPriceIds();
    if (pid === meters.callMinutes) setMeterItemCache(orgId, "call_minutes", item.id);
    if (pid === meters.leadsQualified) setMeterItemCache(orgId, "leads_qualified", item.id);
    if (pid === meters.numberRental) setMeterItemCache(orgId, "number_rental", item.id);
    if (pid === meters.coldEmailSends) setMeterItemCache(orgId, "cold_email_sends", item.id);
  }

  const meters = getMeteredPriceIds();
  const desired: Array<{ priceId: string; meter: MeterName }> = [
    { priceId: meters.callMinutes, meter: "call_minutes" },
    { priceId: meters.leadsQualified, meter: "leads_qualified" },
    { priceId: meters.numberRental, meter: "number_rental" },
    { priceId: meters.coldEmailSends, meter: "cold_email_sends" },
  ];

  for (const { priceId, meter } of desired) {
    if (!priceId || existing.has(priceId)) continue;
    try {
      const created = await s.subscriptionItems.create(
        {
          subscription: stripeSubscriptionId,
          price: priceId,
        },
        { idempotencyKey: `add-meter:${stripeSubscriptionId}:${meter}` }
      );
      setMeterItemCache(orgId, meter, created.id);
      logger.info(
        { meter, priceId, itemId: created.id, sub: stripeSubscriptionId },
        "[billing] attached meter"
      );
    } catch (err: any) {
      logger.error(
        { meter, sub: stripeSubscriptionId, err: stripeErrorForLog(err) },
        "[billing] failed to attach meter"
      );
    }
  }
}

/** Stripe has had another request with this key. */
export const ALREADY_REPORTED = "already reported";
export const NO_SUBSCRIPTION = "no stripe subscription";
export const NO_METER = "no item id for the meter";
/** Nothing was sent. */
export const LOOKUP_FAILED = "stripe lookup failed";

/**
 * Report metered usage to Stripe. Idempotent via {orgId}:{meter}:{bucket}.
 *
 * @param bucket  caller-supplied id of what is reported (e.g. the hour,
 *                "2026-04-30T14"); identical buckets dedupe via the Stripe
 *                idempotencyKey.
 */
export async function reportUsage(
  orgId: string,
  meter: MeterName,
  quantity: number,
  bucket: string
): Promise<{ ok: true; usageRecordId: string } | { ok: false; reason: string }> {
  if (quantity <= 0) return { ok: false, reason: "non-positive quantity" };
  // No usage, including number rental, is billed to a deleted organisation (CAL-070).
  if (await isOrgClosed(orgId)) return { ok: false, reason: "organization closed" };

  const { prisma } = await import("@callora/shared");
  const sub = await prisma.subscription.findUnique({
    where: { organizationId: orgId },
    select: { stripeSubscriptionId: true },
  });
  if (!sub?.stripeSubscriptionId) {
    return { ok: false, reason: NO_SUBSCRIPTION };
  }

  let itemId: string | null;
  let s: Stripe;
  try {
    s = await ensureStripe(); // no key: nothing was sent either
    itemId = await resolveMeterItemId(orgId, sub.stripeSubscriptionId, meter);
  } catch (err) {
    logger.warn({ orgId, meter, err: stripeErrorForLog(err) }, "[billing] usage look-up failed");
    return { ok: false, reason: LOOKUP_FAILED };
  }
  if (!itemId) {
    // A price is set, so somebody has to look: this usage isn't billed later.
    if (meterToPriceId(meter)) logger.warn({ orgId, meter, quantity }, "[billing] subscription has no item for this meter");
    return { ok: false, reason: NO_METER };
  }

  try {
    const rec = await timeVendorCall("stripe", "createUsageRecord", () =>
      s.subscriptionItems.createUsageRecord(
        itemId,
        {
          quantity: Math.round(quantity),
          action: "increment",
          timestamp: Math.floor(Date.now() / 1000),
        },
        { idempotencyKey: `usage:${orgId}:${meter}:${bucket}` }
      )
    );
    return { ok: true, usageRecordId: rec.id };
  } catch (err: any) {
    if (err?.type === "StripeIdempotencyError") {
      // Also when Stripe had failed on the first one: then this usage isn't billed.
      logger.warn({ orgId, meter, bucket, quantity }, "[billing] usage not sent again");
      return { ok: false, reason: ALREADY_REPORTED };
    }
    logger.error(
      { orgId, meter, bucket, err: stripeErrorForLog(err) },
      "[billing] reportUsage failed"
    );
    return { ok: false, reason: "stripe error" };
  }
}

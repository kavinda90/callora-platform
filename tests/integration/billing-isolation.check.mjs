// CAL-249 real-database check: one customer can't see or change another customer's
// plan, invoices, card or credit. Calls every signed-in route of the built
// billing-service app; how it works is in _isolation.mjs.
//
//   DATABASE_URL=postgresql://...@localhost:5432/... \
//     node tests/integration/billing-isolation.check.mjs
//
// Run by the `migrations` job in .github/workflows/ci.yml. These routes take no ids of
// customers, so what counts is whose ids they send to Stripe. Stripe is a stand-in: no
// key is real, nothing is charged, and any other request that leaves this machine fails it.

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runIsolationCheck } from "./_isolation.mjs";

// Stripe's client then uses `fetch`, where the stand-in is.
const requireAsBilling = createRequire(new URL("../../services/billing-service/dist/app.js", import.meta.url));
const { NodePlatformFunctions } = requireAsBilling(join(dirname(requireAsBilling.resolve("stripe")), "platform/NodePlatformFunctions.js"));
NodePlatformFunctions.prototype.createDefaultHttpClient = function () {
  return this.createFetchHttpClient();
};

const B = "/api/billing";
const now = () => Math.floor(Date.now() / 1000);
const DUE = 700;
const TOPUP = 500;
const upgrade = () => ({ body: { kind: "upgrade", planTier: "ENTERPRISE", prorationDate: now(), amountDue: DUE } });

const ROUTES = [
  [`GET ${B}/plan`, () => ({}), 200, 200],
  [`GET ${B}/owed`, () => ({}), 200, 200],
  [`GET ${B}/credits`, () => ({}), 200, 200],
  [`GET ${B}/spend-cap`, () => ({}), 200, 200],
  [`GET ${B}/usage`, () => ({}), 200, 200],
  [`POST ${B}/checkout`, (it) => ({ body: { planTier: "PRO", organizationId: it.org } }), 200, 200],
  [`POST ${B}/portal`, (it) => ({ body: { organizationId: it.org } }), 200, 200],
  [`POST ${B}/sync`, () => ({ body: {} }), 200, 200],
  [`POST ${B}/plan/preview`, () => ({ body: { planTier: "ENTERPRISE" } }), 200, 200],
  [`POST ${B}/plan/change`, upgrade, 200, 200],
  [`POST ${B}/plan/change`, () => ({ body: { kind: "downgrade", planTier: "STARTER" } }), 200, 200],
  // Undoes the lower plan of the request before.
  [`POST ${B}/plan/keep`, () => ({ body: {} }), 200, 200],
  [`POST ${B}/credits/setup-intent`, () => ({ body: {} }), 200, 200],
  // Its own card: Stripe itself refuses one that belongs to another of its customers.
  [`POST ${B}/credits/payment-method`, (_it, own) => ({ body: { paymentMethodId: own.newCard } }), 200, 200],
  // With B's key A makes a payment of its own. B's is already paid.
  [`POST ${B}/credits/topup`, (it) => ({ body: { amountCents: TOPUP, key: it.topupKey } }), 200, 200],
];

const INTERNAL = "internal: the caller names the organisation";
const ELSEWHERE = {
  "GET /health": "no data",
  "POST /api/billing/webhook": "no session: Stripe's signature (stripeWebhook.test.ts, stripeEvents.test.ts)",
  "POST /internal/spend-cap/check": INTERNAL,
  "POST /internal/spend-cap/release": INTERNAL,
  "POST /internal/usage/report": INTERNAL,
  "POST /internal/deletion/cancel-subscription": INTERNAL,
  "POST /internal/overdue/cancel-subscription": INTERNAL,
  "POST /internal/trial/payment": INTERNAL,
};

const TIERS = ["STARTER", "PRO", "ENTERPRISE"];
const plans = {};
const madePlans = [];
/** Subscriptions with a lower plan that hasn't started. */
const scheduled = new Set();
let subscribed = true;
/** Checkout pages. */
const pages = [];

const price = (id) => ({
  id, active: true, currency: "usd", recurring: { interval: "month", interval_count: 1, usage_type: "licensed" },
  unit_amount: 1000 * (1 + TIERS.findIndex((tier) => plans[tier].stripePriceId === id)),
});
const PERIOD_END = now() + 20 * 86_400;
function subscription(id) {
  const schedule = {
    id: `schedule-${id}`, end_behavior: "release",
    phases: [{ start_date: PERIOD_END, items: [{ price: plans.STARTER.stripePriceId }], discounts: [] }],
  };
  return {
    id, status: "active", customer: id.replace("subscription", "customer"), created: 1, current_period_end: PERIOD_END,
    schedule: scheduled.has(id) ? schedule : null,
    items: { data: [{ id: `item-${id}`, quantity: 1, price: price(plans.PRO.stripePriceId) }] },
  };
}
const list = (...data) => ({ object: "list", data, has_more: false });

/** Stripe, as far as these routes need it. Every answer is about the ids in the request. */
function stripe(url, init) {
  if (url.hostname !== "api.stripe.com") return null;
  const asked = init?.method === "GET" ? url.searchParams : new URLSearchParams(String(init?.body ?? ""));
  const [resource, id, action] = url.pathname.replace("/v1/", "").split("/");
  const customer = asked.get("customer");
  if (resource === "checkout" && action) {
    const page = pages.find((p) => p.id === action);
    page.status = "expired";
    return page;
  }
  switch (`${init?.method} ${resource}${id ? (["create_preview", "sessions"].includes(id) ? `/${id}` : "/:id") : ""}${action ? `/${action}` : ""}`) {
    case "GET subscriptions": return subscribed ? list(subscription(customer.replace("customer", "subscription"))) : list();
    case "GET subscriptions/:id":
    case "POST subscriptions/:id": return subscription(id);
    case "GET prices/:id": return price(id);
    case "GET invoices": return list({ id: `invoice-${customer}`, number: customer, status: asked.get("status"), amount_remaining: 1, currency: "usd", created: 1 });
    case "POST invoices/create_preview": return { amount_due: DUE, currency: "usd" };
    case "GET checkout/sessions": return list(...pages.filter((p) => p.status === "open" && (!customer || p.customer === customer)));
    case "POST checkout/sessions":
      pages.push({ id: `page-${pages.length}`, mode: "subscription", status: "open", created: now(), customer, url: "https://checkout.test", asked });
      return pages.at(-1);
    case "POST billing_portal/sessions": return { url: `https://portal.test/${customer}` };
    case "POST customers": return { id: `new-customer-of-${asked.get("metadata[organizationId]")}` };
    case "POST customers/:id": return { id };
    case "POST setup_intents": return { client_secret: `secret-${customer}` };
    case "POST payment_methods/:id/attach": return { id, customer };
    case "POST payment_intents": {
      const metadata = Object.fromEntries(["organizationId", "kind", "topupId"].map((key) => [key, asked.get(`metadata[${key}]`)]));
      return { id: `payment-${customer}`, status: "succeeded", currency: "usd", amount_received: Number(asked.get("amount")), metadata };
    }
    case "POST subscription_schedules": {
      const from = asked.get("from_subscription");
      scheduled.add(from);
      return { id: `schedule-${from}`, phases: [{ start_date: 1, end_date: PERIOD_END, discounts: [] }] };
    }
    case "POST subscription_schedules/:id": return { id };
    case "POST subscription_schedules/:id/release":
      scheduled.delete(id.replace("schedule-", ""));
      return { id };
    default: return null;
  }
}

const BALANCE = { a: 111_111, b: 222_222 };

async function seed({ db, run, organizationId, mark, id }) {
  for (const [n, tier] of TIERS.entries()) {
    plans[tier] ??= await db.plan.findUnique({ where: { tier } });
    if (plans[tier]) continue;
    plans[tier] = await db.plan.create({
      data: { tier, name: tier, stripePriceId: `${run}-price-${n}`, monthlyCallQuota: 1, monthlyLeadQuota: 1, seatLimit: 1, priceCents: 1 },
    });
    madePlans.push(plans[tier].id);
  }
  const topupKey = randomUUID();
  await db.subscription.create({
    data: { organizationId, planId: plans.PRO.id, status: "ACTIVE", stripeCustomerId: id("customer"), stripeSubscriptionId: id("subscription"), currentPeriodEnd: new Date(PERIOD_END * 1000) },
  });
  await db.tenantProvisioning.create({ data: { organizationId, stripeCustomerId: id("customer"), defaultPaymentMethodId: id("card") } });
  await db.creditLedger.create({
    data: {
      id: id("ledger"), organizationId, balanceCents: BALANCE[mark.at(-1)], lifetimeAddedCents: TOPUP,
      transactions: {
        create: [{
          id: `topup:${organizationId}:${topupKey}`, organizationId, kind: "TOPUP", amountCents: TOPUP, balanceAfterCents: TOPUP, ref: id("payment"),
          metadata: { key: topupKey, amountCents: TOPUP, customerId: id("customer"), paymentMethodId: id("card"), userId: id("user") },
        }],
      },
    },
  });
  const today = new Date(new Date().setUTCHours(0, 0, 0, 0));
  await db.spendCap.create({
    data: { organizationId, dailyCapCents: 9000, monthlyCapCents: 90_000, currentDayCents: BALANCE[mark.at(-1)], currentMonthCents: 1, lastDayResetAt: today, lastMonthResetAt: today },
  });
  return { topupKey, card: id("card"), newCard: id("new-card"), customer: id("customer") };
}

/** B has a top-up that isn't confirmed. It must not hold up A's, nor be shown to A. */
async function prepare({ db, org, b }) {
  const key = randomUUID();
  const ledger = await db.creditLedger.findUnique({ where: { organizationId: org.b } });
  await db.creditTransaction.create({
    data: {
      id: `topup:${org.b}:${key}`, ledgerId: ledger.id, organizationId: org.b, kind: "TOPUP_PENDING", amountCents: 0, balanceAfterCents: 0,
      metadata: { key, amountCents: TOPUP, customerId: b.ids.customer, paymentMethodId: b.ids.card, userId: b.ids.user },
    },
  });
}

async function cases({ check, db, org, a, b, send, assertUntouched }) {
  const both = { organizationId: { in: [org.a, org.b] } };
  /** B first: a changed row moves to the end, and a lookup without its filter must find B's. */
  const giveBack = async (model) => {
    for (const { ids } of [b, a]) await db[model].update({ where: { organizationId: ids.org }, data: { stripeCustomerId: ids.customer } });
  };

  await check("each customer sees its own credit", async () => {
    const card = (defaultPaymentMethodId) => db.tenantProvisioning.update({ where: { organizationId: org.a }, data: { defaultPaymentMethodId } });
    await card(null);
    for (const [who, other, answer] of [
      [a, org.b, { hasPaymentMethod: false, balanceCents: BALANCE.a }],
      [b, org.a, { hasPaymentMethod: true, balanceCents: BALANCE.b }],
    ]) {
      const { text } = await send(who.token, `GET ${B}/credits`, { query: { organizationId: other } });
      assert.deepEqual(JSON.parse(text), answer);
    }
    await card(a.ids.card);
  });

  await check("the spending limits are the caller's own, and nothing else is told", async () => {
    for (const [who, other] of [[a, org.b], [b, org.a]]) {
      const { text } = await send(who.token, `GET ${B}/spend-cap`, { query: { organizationId: other, orgId: other } });
      assert.deepEqual(JSON.parse(text), {
        dailyCapCents: 9000, currentDayCents: who === a ? BALANCE.a : BALANCE.b, monthlyCapCents: 90_000, currentMonthCents: 1, trial: false,
      });
    }
  });

  await check("a checkout page is the caller's own, and nobody else's is closed", async () => {
    subscribed = false;
    const others = { id: "page-of-b", mode: "subscription", status: "open", created: 1, customer: b.ids.customer };
    pages.push(others);
    const { status, text } = await send(a.token, `POST ${B}/checkout`, { body: { planTier: "PRO", organizationId: org.b }, query: { organizationId: org.b } });
    subscribed = true;
    assert.equal(status, 200, text);
    assert.ok(text.includes("checkout.test"), text);
    const { asked } = pages.at(-1);
    assert.equal(asked.get("customer"), a.ids.customer);
    // The webhook gives the plan to the organisation named here.
    for (const key of ["client_reference_id", "metadata[organizationId]", "subscription_data[metadata][organizationId]"]) {
      assert.equal(asked.get(key), org.a, key);
    }
    assert.equal(others.status, "open");
    await assertUntouched(text, "checkout");
  });

  /** `fn` with these tables' Stripe customers missing for both; what it finds changed after that is A's doing. */
  const without = async (models, fn) => {
    for (const model of models) await db[model].updateMany({ where: both, data: { stripeCustomerId: null } });
    await assertUntouched("", "").catch(() => {}); // The change above is the new start.
    try {
      await fn();
    } finally {
      for (const model of models) await giveBack(model);
    }
  };

  await check("without a subscription, the portal opens for the customer of the caller's own top-ups", () =>
    without(["subscription"], async () => {
      const { status, text } = await send(a.token, `POST ${B}/portal`, { body: {} });
      assert.equal(status, 200, text);
      assert.ok(text.includes(a.ids.customer), text);
      await assertUntouched(text, "portal");
    }));

  await check("a new Stripe customer is stored for the caller only", () =>
    without(["subscription", "tenantProvisioning"], async () => {
      const { status, text } = await send(a.token, `POST ${B}/credits/setup-intent`, { body: {} });
      assert.equal(status, 200, text);
      const stored = await db.tenantProvisioning.findUnique({ where: { organizationId: org.a } });
      assert.equal(stored.stripeCustomerId, `new-customer-of-${org.a}`);
      await assertUntouched(text, "credits/setup-intent");
    }));
}

await runIsolationCheck({
  prefix: "billing-isolation check",
  self: fileURLToPath(import.meta.url),
  service: "billing-service",
  env: { STRIPE_SECRET_KEY: "fake-key" },
  routes: ROUTES,
  elsewhere: ELSEWHERE,
  // Their answers name no customer. For the plan, what is sent to Stripe does; the credit has a case.
  unmarked: /billing\/(plan|credits|spend-cap|usage)$/,
  vendorAnswer: stripe,
  seed,
  prepare,
  cases,
  async cleanUpFirst({ db, where }) {
    await db.subscription.deleteMany({ where });
    await db.plan.deleteMany({ where: { id: { in: madePlans } } });
  },
});

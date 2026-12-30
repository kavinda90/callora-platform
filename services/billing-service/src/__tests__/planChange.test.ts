/**
 * CAL-205: a subscriber changes plan. The real routes and wrapper; Stripe is a
 * small fake with state, which charges the amount of its own preview.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import jwt from "jsonwebtoken";
import type { AddressInfo } from "node:net";
import { prisma } from "@callora/shared";

type Row = Record<string, any>;
const h = vi.hoisted(() => {
  process.env.NEXTAUTH_SECRET = "test-nextauth-secret-0123456789abcdef";
  return {
    sub: {} as Row,
    prices: {} as Record<string, Row>,
    invoices: [] as Row[],
    schedules: [] as Row[],
    keyed: new Map<string, object>(),
    calls: [] as [string, any][],
    card: "ok" as "ok" | "declined",
    due: 5000,
    fail: {} as Record<string, unknown>,
    event: {} as Row,
    locked: new Set<string>(),
  };
});

vi.mock("../../../../shared/src/prisma/index", async () => ({
  default: (await vi.importActual<any>("../../../../tests/_helpers/fake-org-db")).fakeOrgDb(),
}));
vi.mock("@callora/shared", async () => ({
  ...(await vi.importActual<object>("@callora/shared")),
  prisma: (await vi.importActual<any>("../../../../tests/_helpers/fake-org-db")).fakeOrgDb(),
}));
vi.mock("../config.js", () => ({ getServiceSecret: async () => "key-1" }));
vi.mock("stripe", () => {
  const called = (name: string, params?: unknown) => {
    h.calls.push([name, params]);
    if (h.fail[name]) throw h.fail[name];
  };
  const item = (id: string) => h.sub.items.data.find((i: Row) => i.id === id);
  const openSchedule = () => h.schedules.find((s) => s.status === "active") ?? null;
  return {
    default: class {
      webhooks = { constructEvent: () => h.event };
      prices = {
        retrieve: async (id: string) => {
          if (!h.prices[id]) throw Object.assign(new Error("none"), { code: "resource_missing" });
          return h.prices[id];
        },
      };
      subscriptions = {
        retrieve: async () => structuredClone({ ...h.sub, schedule: openSchedule() }),
        list: () => (async function* () {})(),
        update: async (_id: string, p: Row, o: Row) => {
          called("update", p);
          const known = h.keyed.get(o.idempotencyKey);
          if (known) return known;
          const invoice = { id: `in_${h.invoices.length + 1}`, status: "paid", amount: h.due, billing_reason: "subscription_update" };
          h.invoices.push(invoice);
          h.sub.latest_invoice = invoice.id;
          if (h.card === "ok") item(p.items[0].id).price = h.prices[p.items[0].price];
          else {
            invoice.status = "open";
            h.sub.pending_update = {
              expires_at: 1,
              subscription_items: h.sub.items.data.map((i: Row) => (i.id === p.items[0].id ? { ...i, price: h.prices[p.items[0].price] } : i)),
            };
          }
          const answer = structuredClone(h.sub);
          h.keyed.set(o.idempotencyKey, answer);
          return answer;
        },
      };
      invoices = {
        createPreview: async (p: Row) => {
          called("preview", p);
          return { amount_due: h.due, currency: "usd" };
        },
        list: async ({ status }: Row) => ({ data: h.invoices.filter((i) => i.status === status) }),
        voidInvoice: async (id: string) => {
          called("void", id);
          const invoice = h.invoices.find((i) => i.id === id)!;
          if (invoice.status !== "open") throw new Error("not open");
          invoice.status = "void";
          h.sub.pending_update = null;
        },
        retrieve: async (id: string) => h.invoices.find((i) => i.id === id),
      };
      subscriptionSchedules = {
        create: async (p: Row) => {
          called("schedule.create", p);
          if (openSchedule()) throw new Error("already has one");
          const schedule = {
            id: `sched_${h.schedules.length + 1}`,
            status: "active",
            end_behavior: "release",
            phases: [{ start_date: h.sub.current_period_start, end_date: h.sub.current_period_end, discounts: [{ coupon: "co_1" }], items: [] }],
          };
          h.schedules.push(schedule);
          return schedule;
        },
        update: async (id: string, p: Row) => {
          called("schedule.update", p);
          const s = h.schedules.find((x) => x.id === id)!;
          s.phases = p.phases.map((ph: Row, i: number) => ({ start_date: h.sub.current_period_end, ...ph, ...(i ? {} : { start_date: ph.start_date }) }));
        },
        release: async (id: string) => {
          called("schedule.release", id);
          h.schedules.find((x) => x.id === id)!.status = "released";
        },
      };
    },
  };
});

import { createApp } from "../app.js";

const db = prisma as unknown as { reset(): void; seed(m: string, r: Row): void; rows(m: string): Row[]; failOnce(m: string, op: string): void; snapshot(): object; onRaw(fn: (sql: string, values: unknown[]) => unknown): void };
let base = "";
let close: () => void;
beforeAll(async () => {
  const server = createApp().listen(0, "127.0.0.1");
  await new Promise((ok) => server.once("listening", ok));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  close = () => {
    server.closeAllConnections();
    server.close();
  };
});
afterAll(() => close());

const price = (id: string, unit_amount: number, more: Row = {}) => ({
  id, unit_amount, currency: "usd", active: true, recurring: { interval: "month", interval_count: 1, usage_type: "licensed" }, ...more,
});
const seconds = () => Math.floor(Date.now() / 1000);
let org = "";
let n = 0;
beforeEach(() => {
  db.reset();
  h.prices = {
    price_starter: price("price_starter", 4900),
    price_pro: price("price_pro", 14900),
    price_ent: price("price_ent", 49900),
    price_min: price("price_min", 10, { recurring: { interval: "month", interval_count: 1, usage_type: "metered" } }),
  };
  h.sub = {
    id: "sub_1", status: "active", customer: "cus_1", default_payment_method: "pm_1", metadata: {}, created: 1, pending_update: null, latest_invoice: "in_0",
    cancel_at: null, cancel_at_period_end: false,
    current_period_start: seconds() - 1000, current_period_end: seconds() + 1_000_000,
    items: { data: [{ id: "si_min", price: h.prices.price_min }, { id: "si_plan", quantity: 1, price: h.prices.price_pro }] },
  };
  h.invoices.length = h.schedules.length = h.calls.length = 0;
  h.keyed.clear();
  h.card = "ok";
  h.due = 5000;
  h.fail = {};
  h.locked.clear();
  db.onRaw((sql, [key]) => {
    expect(sql).toContain("pg_try_advisory_xact_lock(hashtext(?))");
    h.calls.push(["lock", key]);
    return [{ locked: !h.locked.has(String(key)) }];
  });
  org = `org-plan-${++n}`; // its own rate limit
  db.seed("organization", { id: org, status: "ACTIVE", gdprDeletedAt: null });
  for (const tier of ["STARTER", "PRO", "ENTERPRISE", "FREE"]) {
    db.seed("plan", { id: `p-${tier}`, tier, name: tier, stripePriceId: { STARTER: "price_starter", PRO: "price_pro", ENTERPRISE: "price_ent" }[tier] ?? "price_free" });
  }
  db.seed("subscription", { id: "s", organizationId: org, planId: "p-PRO", status: "ACTIVE", stripeSubscriptionId: "sub_1", stripeCustomerId: "cus_1" });
  db.seed("user", { id: "u", organizationId: org, role: "ADMIN", tokenVersion: 0, emailVerified: true, email: "a@acme.test" });
});

async function api(method: string, path: string, body?: object, role = "ADMIN", claims: Row = {}) {
  const token = jwt.sign({ userId: "u", organizationId: org, email: "a@acme.test", role, tokenVersion: 0, ...claims }, process.env.NEXTAUTH_SECRET!);
  const res = await fetch(`${base}/api/billing${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: body && JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as Row };
}
const names = () => h.calls.map(([name]) => name).filter((name) => name !== "lock");
const preview = (planTier: string) => api("POST", "/plan/preview", { planTier });
async function upgrade(planTier = "ENTERPRISE", change: Row = {}) {
  const { body } = await preview(planTier);
  return api("POST", "/plan/change", { planTier, kind: "upgrade", prorationDate: body.prorationDate, amountDue: body.amountDue, ...change });
}
const planId = () => db.rows("subscription")[0].planId;
const actions = () => db.rows("auditLog").map((r) => r.action);

describe("what the page shows", () => {
  it("someone whose first payment wasn't completed is offered the plans again (CAL-264)", async () => {
    h.sub.status = "incomplete_expired";
    await (prisma as any).subscription.updateMany({ where: { organizationId: org }, data: { status: "INCOMPLETE" } });
    expect((await api("GET", "/plan")).body.choices.map((p: Row) => p.tier)).toEqual(["STARTER", "PRO"]);
  });

  it("each plan to choose says what it allows (CAL-303)", async () => {
    await (prisma as any).plan.updateMany({ where: { tier: "STARTER" }, data: { monthlyCallQuota: 500, maxCallsPerMonth: null, monthlyLeadQuota: 1_000, maxPlacesPerMonth: 3_000, maxGeminiTokensPerMonth: 10_000_000, maxEmailsPerMonth: 5_000, seatLimit: 3 } });
    await (prisma as any).plan.updateMany({ where: { tier: "ENTERPRISE" }, data: { monthlyCallQuota: 5, maxCallsPerMonth: 9, monthlyLeadQuota: 7, maxPlacesPerMonth: null, maxGeminiTokensPerMonth: null, maxEmailsPerMonth: null, seatLimit: null } });
    const starter = { calls: 500, minutes: 600, leads: 1_000, searches: 150, aiTokens: 10_000_000, emails: 5_000, people: 3 };
    expect((await api("GET", "/plan")).body.options.map((o: Row) => o.limits)).toEqual([
      starter,
      { calls: 9, minutes: null, leads: 7, searches: null, aiTokens: null, emails: null, people: null },
    ]);
    await (prisma as any).subscription.updateMany({ where: { organizationId: org }, data: { stripeSubscriptionId: null } });
    expect((await api("GET", "/plan")).body.choices[0]).toMatchObject({ tier: "STARTER", name: "STARTER", limits: starter });
  });

  it("the plan paid for, the others and their direction", async () => {
    const { body } = await api("GET", "/plan");
    expect(body).toMatchObject({ current: { tier: "PRO", amount: 14900, currency: "usd" }, interval: "month", scheduled: null, cancelsAt: null });
    expect(body.options.map((o: Row) => [o.tier, o.amount, o.kind])).toEqual([["STARTER", 4900, "downgrade"], ["ENTERPRISE", 49900, "upgrade"]]);
  });

  it.each<[string, () => void]>([
    ["no subscription", () => void (db.rows("subscription"), ((prisma as any).subscription.updateMany({ where: { organizationId: org }, data: { stripeSubscriptionId: null } })))],
    ["an overdue one", () => void (h.sub.status = "past_due")],
    ["one with a price of no plan", () => void (h.sub.items.data = [h.sub.items.data[0]])],
  ])("%s: nothing to change", async (_what, arrange) => {
    arrange();
    const { body } = await api("GET", "/plan");
    expect(body.current).toBeNull();
    // Only someone without a subscription may buy one here (CAL-264).
    expect(body.choices.map((p: Row) => p.tier)).toEqual(_what === "no subscription" ? ["STARTER", "PRO"] : []);
    expect((await preview("ENTERPRISE")).status).toBe(409);
  });

  it.each<[string, Row | undefined]>([
    ["missing in Stripe", undefined],
    ["yearly", price("price_ent", 1, { recurring: { interval: "year", interval_count: 1 } })],
    ["in another currency", price("price_ent", 49900, { currency: "eur" })],
    ["archived", price("price_ent", 49900, { active: false })],
  ])("a plan whose price is %s isn't offered or sold", async (_what, changed) => {
    if (changed) h.prices.price_ent = changed;
    else delete h.prices.price_ent;
    expect((await api("GET", "/plan")).body.options.map((o: Row) => o.tier)).toEqual(["STARTER"]);
    expect((await preview("ENTERPRISE")).body.error).toBe("unavailable");
  });
});

describe("a higher plan", () => {
  it("shows the difference, charges it at once and stores the plan", async () => {
    const shown = await preview("ENTERPRISE");
    expect(shown.body).toMatchObject({ kind: "upgrade", amountDue: 5000, currency: "usd", newAmount: 49900 });
    expect(h.calls.map(([name]) => name)).toEqual(["preview"]);
    const res = await upgrade();
    expect(res).toMatchObject({ status: 200, body: { kind: "upgrade", name: "ENTERPRISE" } });
    // Stripe answers a repeated key with the first answer, so the key names the subscription.
    expect([...h.keyed.keys()]).toEqual([expect.stringContaining("sub_1")]);
    const sent = h.calls.find(([name]) => name === "update")![1];
    expect(sent).toMatchObject({
      items: [{ id: "si_plan", price: "price_ent" }],
      proration_behavior: "always_invoice",
      payment_behavior: "pending_if_incomplete",
    });
    const quoted = h.calls.filter(([name]) => name === "preview").at(-1)![1].subscription_details;
    expect(quoted).toEqual({ items: sent.items, proration_behavior: sent.proration_behavior, proration_date: sent.proration_date });
    expect(planId()).toBe("p-ENTERPRISE");
    expect(actions()).toEqual(["billing.plan.change_requested", "billing.plan.change"]);
  });

  it("not paid: the plan stays, the invoice is voided, and trying again works", async () => {
    h.card = "declined";
    const res = await upgrade();
    expect(res).toMatchObject({ status: 402, body: { error: "payment_failed" } });
    expect(planId()).toBe("p-PRO");
    expect(h.invoices.map((i) => i.status)).toEqual(["void"]);
    expect(actions()).toEqual(["billing.plan.change_requested", "billing.plan.change_failed"]);
    expect(db.rows("auditLog")[1].metadata).toMatchObject({ planTier: "ENTERPRISE", amountDue: 5000, reason: "payment_failed" });
    h.card = "ok";
    h.due = 4999; // time has passed
    expect((await upgrade()).status).toBe(200);
    expect(planId()).toBe("p-ENTERPRISE");
  });

  it("paid while it was being withdrawn: it counts", async () => {
    h.card = "declined";
    h.fail.void = new Error("already paid");
    const { body } = await preview("ENTERPRISE");
    const real = h.sub.items.data[1];
    const pay = vi.spyOn(h.keyed, "set").mockImplementationOnce(() => ((real.price = h.prices.price_ent), h.keyed));
    const res = await api("POST", "/plan/change", { planTier: "ENTERPRISE", kind: "upgrade", prorationDate: body.prorationDate, amountDue: 5000 });
    pay.mockRestore();
    expect(res.status).toBe(200);
    expect(planId()).toBe("p-ENTERPRISE");
  });

  it("neither paid nor withdrawn: says that it isn't settled", async () => {
    h.card = "declined";
    h.fail.void = new Error("down");
    expect(await upgrade()).toMatchObject({ status: 502, body: { error: "payment_pending" } });
    expect(planId()).toBe("p-PRO");
  });

  it("two clicks on one offer charge once", async () => {
    const { body } = await preview("ENTERPRISE");
    const confirm = { planTier: "ENTERPRISE", kind: "upgrade", prorationDate: body.prorationDate, amountDue: body.amountDue };
    const both = await Promise.all([api("POST", "/plan/change", confirm), api("POST", "/plan/change", confirm)]);
    expect(both.some((r) => r.status === 200)).toBe(true);
    expect(h.invoices).toHaveLength(1);
  });

  it.each<[string, Row]>([
    ["another amount", { amountDue: 1 }],
    ["an offer that is too old", { prorationDate: seconds() - 3600 }],
    ["an offer from the future", { prorationDate: seconds() + 3600 }],
    ["shown as a lower plan", { kind: "downgrade" }],
  ])("%s: nothing is charged", async (_what, change) => {
    expect(await upgrade("ENTERPRISE", change)).toMatchObject({ status: 409, body: { error: "quote_changed" } });
    expect(names()).not.toContain("update");
  });

  it("while another change runs: refused before Stripe is asked anything", async () => {
    const { body } = await preview("ENTERPRISE");
    h.calls.length = 0;
    h.locked.add(`plan-change:${org}`);
    const confirm = { planTier: "ENTERPRISE", kind: "upgrade", prorationDate: body.prorationDate, amountDue: 5000 };
    for (const [path, sent] of [["/plan/change", confirm], ["/plan/change", { planTier: "STARTER", kind: "downgrade" }], ["/plan/keep", {}]] as const) {
      expect(await api("POST", path, sent), path).toMatchObject({ status: 409, body: { error: "in_progress" } });
    }
    expect(names()).toEqual([]);
  });

  it("one left unpaid by a request that was cut off is withdrawn before the next", async () => {
    h.card = "declined";
    h.fail.void = new Error("down");
    await upgrade();
    h.fail = {};
    h.card = "ok";
    h.due = 4999;
    expect((await upgrade()).status).toBe(200);
    expect(h.invoices.map((i) => i.status)).toEqual(["void", "paid"]);
  });

  it("a renewal made since is not voided with it", async () => {
    h.card = "declined";
    h.fail.void = new Error("down");
    await upgrade();
    h.fail = {};
    h.card = "ok";
    h.due = 4999;
    h.invoices.push({ id: "in_renewal", status: "open", billing_reason: "subscription_cycle" });
    h.sub.latest_invoice = "in_renewal";
    expect((await upgrade()).status).toBe(200);
    expect(h.invoices.map((i) => i.status)).toEqual(["void", "open", "paid"]);
  });

  it("Stripe is slow: nothing is charged late", async () => {
    const { body } = await preview("ENTERPRISE");
    const real = Date.now;
    const spy = vi.spyOn(Date, "now").mockImplementation(() => real() + (names().filter((x) => x === "preview").length > 1 ? 31_000 : 0));
    const res = await api("POST", "/plan/change", { planTier: "ENTERPRISE", kind: "upgrade", prorationDate: body.prorationDate, amountDue: 5000 });
    spy.mockRestore();
    expect(res).toMatchObject({ status: 503, body: { error: "too_slow" } });
    expect(h.invoices).toEqual([]);
  });

  it("one left unpaid that can't be withdrawn: nothing more is charged", async () => {
    h.card = "declined";
    h.fail.void = new Error("down");
    await upgrade();
    h.card = "ok";
    expect((await upgrade()).body.error).toBe("payment_pending");
    expect(h.invoices).toHaveLength(1);
  });

  it("paid, but storing it fails: it's a success, and Stripe's event stores it", async () => {
    db.failOnce("subscription", "updateMany");
    expect((await upgrade()).status).toBe(200);
    expect(h.invoices.map((i) => i.status)).toEqual(["paid"]);
  });

  it("an error from Stripe says nothing of its text", async () => {
    h.fail.update = new Error("sk_live_secret");
    const res = await upgrade();
    expect(res.status).toBe(502);
    expect(JSON.stringify(res.body)).not.toContain("sk_live");
    expect(planId()).toBe("p-PRO");
  });
});

describe("a lower plan", () => {
  const change = () => api("POST", "/plan/change", { planTier: "STARTER", kind: "downgrade" });

  it("starts with the next period, charges nothing, and can be undone", async () => {
    expect((await preview("STARTER")).body).toMatchObject({ kind: "downgrade", newAmount: 4900 });
    expect((await change()).status).toBe(200);
    expect(names()).toEqual(["schedule.create", "schedule.update"]);
    const sent = h.calls.find(([name]) => name === "schedule.update")![1];
    expect(sent.end_behavior).toBe("release");
    expect(sent.phases).toMatchObject([
      { items: [{ price: "price_min", quantity: undefined }, { price: "price_pro", quantity: 1 }], end_date: h.sub.current_period_end, discounts: [{ coupon: "co_1" }], default_payment_method: "pm_1" },
      { items: [{ price: "price_min", quantity: undefined }, { price: "price_starter", quantity: 1 }], proration_behavior: "none", iterations: 1, discounts: [{ coupon: "co_1" }], default_payment_method: "pm_1" },
    ]);
    expect(planId()).toBe("p-PRO");
    expect((await api("GET", "/plan")).body.scheduled).toEqual({ name: "STARTER", at: new Date(h.sub.current_period_end * 1000).toISOString() });

    expect((await upgrade()).body.error).toBe("invalid_request");
    expect((await preview("ENTERPRISE")).body.error).toBe("change_scheduled");
    expect((await api("POST", "/plan/keep")).status).toBe(200);
    expect((await api("GET", "/plan")).body.scheduled).toBeNull();
    expect((await api("POST", "/plan/keep")).body.error).toBe("nothing_scheduled");
    expect(actions()).toEqual(["billing.plan.change_requested", "billing.plan.change_undone", "billing.plan.change_undone", "billing.plan.change_failed"]);
  });

  it("a schedule that has done its work is released before the next change", async () => {
    h.schedules.push({ id: "sched_old", status: "active", end_behavior: "release", phases: [{ start_date: seconds() - 10, end_date: seconds() + 10, items: [] }] });
    expect((await change()).status).toBe(200);
    expect(names()).toEqual(["schedule.release", "schedule.create", "schedule.update"]);
  });

  it("a schedule that an operator made to end the subscription stays", async () => {
    h.schedules.push({ id: "sched_end", status: "active", end_behavior: "cancel", phases: [{ start_date: seconds() - 10, end_date: seconds() + 10, items: [] }] });
    expect((await change()).body.error).toBe("unavailable");
    expect(h.schedules[0].status).toBe("active");
  });

  it("only half set up: the schedule is released again", async () => {
    h.fail["schedule.update"] = new Error("down");
    expect((await change()).status).toBe(502);
    expect(h.schedules.map((s) => s.status)).toEqual(["released"]);
    expect(db.rows("auditLog").map((x) => x.metadata.reason)).toEqual([undefined, "unknown"]);
  });
});

describe("refused", () => {
  it.each(["USER", "MEMBER"])("role %s", async (role) => {
    (prisma as any).user.updateMany({ where: { id: "u" }, data: { role } });
    for (const [method, path] of [["GET", "/plan"], ["POST", "/plan/preview"], ["POST", "/plan/change"], ["POST", "/plan/keep"]]) {
      expect((await api(method, path, method === "POST" ? { planTier: "STARTER", kind: "downgrade" } : undefined, role)).status, path).toBe(403);
    }
    expect(h.calls).toEqual([]);
  });

  it("an operator signed in as the customer", async () => {
    const before = db.snapshot();
    const paths = [
      ["/plan/change", { planTier: "STARTER", kind: "downgrade" }], ["/plan/keep", {}], ["/checkout", { planTier: "STARTER" }], ["/portal", {}],
      ["/credits/setup-intent", {}], ["/credits/payment-method", { paymentMethodId: "pm_1" }],
      ["/credits/topup", { amountCents: 500, key: "7b0c4f3e-8a55-4a0e-9d0e-0d6c1f1e2a3b" }],
    ] as const;
    for (const [path, body] of paths) {
      expect((await api("POST", path, body, "ADMIN", { impersonatedBy: "op-1" })).status, path).toBe(403);
    }
    expect(db.snapshot()).toEqual(before);
    expect(h.calls).toEqual([]);
  });

  it("the same plan, no plan, and a subscription that ends", async () => {
    expect((await preview("PRO")).body.error).toBe("same_plan");
    expect((await preview("FREE")).status).toBe(400);
    h.sub.cancel_at_period_end = true;
    expect((await preview("ENTERPRISE")).body.error).toBe("cancelling");
    expect((await api("GET", "/plan")).body.cancelsAt).toBeTruthy();
    expect(h.calls).toEqual([]);
  });
});

describe("Stripe's event of an upgrade that wasn't paid", () => {
  const event = async (billing_reason: string, status: string) => {
    h.invoices.push({ id: "in_9", status: "open", customer: "cus_1", subscription: "sub_1", billing_reason });
    h.sub.status = status;
    h.event = { id: `evt_${n}_${h.invoices.length}`, type: "invoice.payment_failed", data: { object: h.invoices[0] } };
    const res = await fetch(`${base}/api/billing/webhook`, { method: "POST", headers: { "stripe-signature": "x", "content-type": "application/json" }, body: "{}" });
    expect(res.status).toBe(200);
    return db.rows("organization")[0].status;
  };
  it("doesn't make the customer overdue", async () => {
    expect(await event("subscription_update", "active")).toBe("ACTIVE");
    expect(db.rows("subscription")[0].status).toBe("ACTIVE");
  });
  it("customer.subscription.updated withdraws it as well", async () => {
    h.card = "declined";
    h.fail.void = new Error("down");
    await upgrade();
    h.fail = {};
    const object = structuredClone({ ...h.sub, metadata: { organizationId: org } });
    h.event = { id: `evt_u_${n}`, type: "customer.subscription.updated", data: { object, previous_attributes: {} } };
    const res = await fetch(`${base}/api/billing/webhook`, { method: "POST", headers: { "stripe-signature": "x", "content-type": "application/json" }, body: "{}" });
    expect(res.status).toBe(200);
    expect(h.invoices[0].status).toBe("void");
    expect(planId()).toBe("p-PRO");
  });
  it("withdraws it if the request that made it is gone, and not a paid one", async () => {
    h.card = "declined";
    h.fail.void = new Error("down");
    await upgrade();
    h.fail = {};
    Object.assign(h.invoices[0], { customer: "cus_1", subscription: "sub_1" });
    expect(await event("subscription_update", "active")).toBe("ACTIVE");
    expect(h.invoices[0].status).toBe("void");
    expect(h.sub.pending_update).toBeNull();
    h.calls.length = 0;
    h.invoices[0].status = "open";
    await event("subscription_update", "active");
    expect(names()).toEqual([]);
  });
  it.each([["subscription_cycle", "active"], ["subscription_update", "past_due"]])("%s, %s: overdue as before", async (reason, status) => {
    expect(await event(reason, status)).toBe("PAST_DUE");
  });
});

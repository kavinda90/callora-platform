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
          const invoice = { id: `in_${h.invoices.length + 1}`, status: "paid", amount: h.due };
          h.invoices.push(invoice);
          h.sub.latest_invoice = invoice.id;
          if (h.card === "ok") item(p.items[0].id).price = h.prices[p.items[0].price];
          else {
            invoice.status = "open";
            h.sub.pending_update = { expires_at: 1 };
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

const db = prisma as unknown as { reset(): void; seed(m: string, r: Row): void; rows(m: string): Row[] };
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
    id: "sub_1", status: "active", customer: "cus_1", metadata: {}, created: 1, pending_update: null, latest_invoice: "in_0",
    cancel_at: null, cancel_at_period_end: false,
    current_period_start: seconds() - 1000, current_period_end: seconds() + 1_000_000,
    items: { data: [{ id: "si_min", price: h.prices.price_min }, { id: "si_plan", quantity: 1, price: h.prices.price_pro }] },
  };
  h.invoices.length = h.schedules.length = h.calls.length = 0;
  h.keyed.clear();
  h.card = "ok";
  h.due = 5000;
  h.fail = {};
  org = `org-plan-${++n}`; // its own rate limit
  db.seed("organization", { id: org, status: "ACTIVE", gdprDeletedAt: null });
  for (const tier of ["STARTER", "PRO", "ENTERPRISE", "FREE"]) {
    db.seed("plan", { id: `p-${tier}`, tier, name: tier, stripePriceId: { STARTER: "price_starter", PRO: "price_pro", ENTERPRISE: "price_ent" }[tier] ?? "price_free" });
  }
  db.seed("subscription", { id: "s", organizationId: org, planId: "p-PRO", status: "ACTIVE", stripeSubscriptionId: "sub_1", stripeCustomerId: "cus_1" });
  db.seed("user", { id: "u", organizationId: org, role: "ADMIN", tokenVersion: 0, emailVerified: true, email: "a@acme.test" });
});

async function api(method: string, path: string, body?: object, role = "ADMIN") {
  const token = jwt.sign({ userId: "u", organizationId: org, email: "a@acme.test", role, tokenVersion: 0 }, process.env.NEXTAUTH_SECRET!);
  const res = await fetch(`${base}/api/billing${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: body && JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as Row };
}
const names = () => h.calls.map(([name]) => name);
const preview = (planTier: string) => api("POST", "/plan/preview", { planTier });
async function upgrade(planTier = "ENTERPRISE", change: Row = {}) {
  const { body } = await preview(planTier);
  return api("POST", "/plan/change", { planTier, kind: "upgrade", prorationDate: body.prorationDate, amountDue: body.amountDue, ...change });
}
const planId = () => db.rows("subscription")[0].planId;
const actions = () => db.rows("auditLog").map((r) => r.action);

describe("what the page shows", () => {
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
    expect((await api("GET", "/plan")).body).toEqual({ current: null });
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
    expect(names()).toEqual(["preview"]);
    const res = await upgrade();
    expect(res).toMatchObject({ status: 200, body: { kind: "upgrade", name: "ENTERPRISE" } });
    const sent = h.calls.find(([name]) => name === "update")![1];
    expect(sent).toMatchObject({
      items: [{ id: "si_plan", price: "price_ent" }],
      proration_behavior: "always_invoice",
      payment_behavior: "pending_if_incomplete",
    });
    const quoted = h.calls.filter(([name]) => name === "preview").at(-1)![1].subscription_details;
    expect(quoted).toEqual({ items: sent.items, proration_behavior: sent.proration_behavior, proration_date: sent.proration_date });
    expect(planId()).toBe("p-ENTERPRISE");
    expect(actions()).toEqual(["billing.plan.change", "billing.plan.change_requested"]);
  });

  it("not paid: the plan stays, the invoice is voided, and trying again works", async () => {
    h.card = "declined";
    const res = await upgrade();
    expect(res).toMatchObject({ status: 402, body: { error: "payment_failed" } });
    expect(planId()).toBe("p-PRO");
    expect(h.invoices.map((i) => i.status)).toEqual(["void"]);
    expect(actions()).toEqual([]);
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
    const sent = h.calls[1][1];
    expect(sent.end_behavior).toBe("release");
    expect(sent.phases).toMatchObject([
      { items: [{ price: "price_min", quantity: undefined }, { price: "price_pro", quantity: 1 }], end_date: h.sub.current_period_end, discounts: [{ coupon: "co_1" }] },
      { items: [{ price: "price_min", quantity: undefined }, { price: "price_starter", quantity: 1 }], proration_behavior: "none", iterations: 1, discounts: [{ coupon: "co_1" }] },
    ]);
    expect(planId()).toBe("p-PRO");
    expect((await api("GET", "/plan")).body.scheduled).toEqual({ name: "STARTER", at: new Date(h.sub.current_period_end * 1000).toISOString() });

    expect((await upgrade()).body.error).toBe("invalid_request");
    expect((await preview("ENTERPRISE")).body.error).toBe("change_scheduled");
    expect((await api("POST", "/plan/keep")).status).toBe(200);
    expect((await api("GET", "/plan")).body.scheduled).toBeNull();
    expect((await api("POST", "/plan/keep")).body.error).toBe("nothing_scheduled");
    expect(actions()).toEqual(["billing.plan.change_requested", "billing.plan.change_undone"]);
  });

  it("a schedule that has done its work is released before the next change", async () => {
    h.schedules.push({ id: "sched_old", status: "active", phases: [{ start_date: seconds() - 10, end_date: seconds() + 10, items: [] }] });
    expect((await change()).status).toBe(200);
    expect(names()).toEqual(["schedule.release", "schedule.create", "schedule.update"]);
  });

  it("only half set up: the schedule is released again", async () => {
    h.fail["schedule.update"] = new Error("down");
    expect((await change()).status).toBe(502);
    expect(h.schedules.map((s) => s.status)).toEqual(["released"]);
    expect(actions()).toEqual([]);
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
    h.event = { id: `evt_${n}`, type: "invoice.payment_failed", data: { object: h.invoices[0] } };
    const res = await fetch(`${base}/api/billing/webhook`, { method: "POST", headers: { "stripe-signature": "x", "content-type": "application/json" }, body: "{}" });
    expect(res.status).toBe(200);
    return db.rows("organization")[0].status;
  };
  it("doesn't make the customer overdue", async () => {
    expect(await event("subscription_update", "active")).toBe("ACTIVE");
    expect(db.rows("subscription")[0].status).toBe("ACTIVE");
  });
  it.each([["subscription_cycle", "active"], ["subscription_update", "past_due"]])("%s, %s: overdue as before", async (reason, status) => {
    expect(await event(reason, status)).toBe("PAST_DUE");
  });
});

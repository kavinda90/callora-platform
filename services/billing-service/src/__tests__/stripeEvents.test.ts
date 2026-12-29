/**
 * CAL-026 — plan tests 16, 18 and the attempts to break it: what each event does
 * to each kind of organisation, failures at every read, odd events, the claim.
 *
 * Real webhook handler and real `isOrgClosed` on the shared fake database;
 * Stripe's answers are faked. What needs real locking is in
 * tests/integration/stripe-events.check.mjs.
 */
import { describe, it, expect, vi, beforeAll, beforeEach, afterAll } from "vitest";
import { prisma } from "@callora/shared";
import { webhookHandler } from "../routes/billing.js";

const stripe = vi.hoisted(() => {
  process.env.NOTIFICATION_SERVICE_URL = "http://notification.test";
  return {
    subs: new Map<string, { status: string; created: number; metadata?: object; customer?: string; items?: object }>(),
    invoices: new Map<string, { status: string; subscription?: unknown }>(),
    calls: [] as string[],
    /** Runs on each read, before the answer is taken. Throwing fails that read. */
    onRead: undefined as undefined | ((call: string) => void),
  };
});

vi.mock("../../../../shared/src/prisma/index", async () => ({
  default: (await vi.importActual<any>("../../../../tests/_helpers/fake-org-db")).fakeOrgDb(),
}));
vi.mock("@callora/shared", async () => ({
  internalHeaders: (await vi.importActual<any>("../../../../shared/src/internal")).internalHeaders,
  prisma: (await vi.importActual<any>("../../../../tests/_helpers/fake-org-db")).fakeOrgDb(),
  isOrgClosed: (await vi.importActual<any>("../../../../shared/src/quota/index")).isOrgClosed,
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("../services/stripe.js", () => {
  const read = (kind: "sub" | "invoice", id: string) => {
    stripe.calls.push(`${kind} ${id}`);
    stripe.onRead?.(`${kind} ${id}`);
    const found = (kind === "sub" ? stripe.subs : stripe.invoices).get(id);
    if (!found) throw Object.assign(new Error("missing"), { code: "resource_missing" });
    return { id, current_period_end: 1_900_000_000, ...found };
  };
  return {
    // The signature has its own tests in stripeWebhook.test.ts.
    verifyWebhook: async (body: unknown) => body,
    stripeErrorForLog: (e: Error) => ({ name: e?.name }),
    publicStripeMessage: () => "",
    clearMeterItemCacheForOrg: vi.fn(),
    ensureStripe: vi.fn(),
    createCheckoutSession: vi.fn(),
    createPortalSession: vi.fn(),
    ensureMeteredItems: async (id: string) => void stripe.calls.push(`metered ${id}`),
    cancelSubscription: async (id: string) => {
      stripe.calls.push(`cancel ${id}`);
      return { cancelledNow: true, comment: null };
    },
    removePaymentMethods: async (customer: string) => void stripe.calls.push(`cards ${customer}`),
    retrieveSubscription: async (id: string) => read("sub", id),
    // As Stripe: without the cancelled ones.
    listOpenSubscriptions: async (customer: string) => {
      stripe.calls.push(`list ${customer}`);
      stripe.onRead?.(`list ${customer}`);
      return [...stripe.subs].filter(([, s]) => s.status !== "canceled").map(([id, s]) => ({ id, metadata: { organizationId: "a" }, ...s }));
    },
    retrieveInvoice: async (id: string) => read("invoice", id),
  };
});

type Row = Record<string, any>;
const db = prisma as unknown as {
  reset(): void;
  seed(model: string, row: Row): void;
  rows(model: string): Row[];
  row(model: string, id: string): Row | undefined;
  snapshot(): Record<string, Row[]>;
  failOnce(model: string, op: string): void;
  after(model: string, op: string, fn: () => void): void;
};

/** What left the service: the number calls and the emails. */
let sent: string[] = [];
beforeAll(() => {
  vi.stubGlobal("fetch", async (url: string, init: { body: string }) => {
    const u = String(url);
    sent.push(u.endsWith("send-email") ? JSON.parse(init.body).template : u.split("/internal/")[1]);
    return new Response("{}", { status: 200 });
  });
  for (const m of ["log", "warn", "error"] as const) vi.spyOn(console, m).mockImplementation(() => undefined);
});
afterAll(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

beforeEach(() => {
  db.reset();
  stripe.subs.clear();
  stripe.invoices.clear();
  stripe.calls.length = 0;
  stripe.onRead = undefined;
  sent = [];
  process.env.CALLING_SERVICE_URL = "http://calling.test";
});

interface Seed {
  org?: string;
  status?: string;
  storedId?: string | null;
  stripeStatus?: string;
  marked?: boolean;
  step?: string;
}
function seed({ org = "ACTIVE", status = "ACTIVE", storedId = "sub_1", stripeStatus = "active", marked = false, step = "choose_plan" }: Seed = {}) {
  db.seed("organization", { id: "a", name: "A", status: org, gdprDeletedAt: marked ? new Date() : null, vapiPhoneNumberId: null, onboardingStep: step });
  db.seed("subscription", { id: "s", organizationId: "a", status, stripeSubscriptionId: storedId, stripeCustomerId: "cus_a" });
  db.seed("user", { id: "u", organizationId: "a", role: "ADMIN", email: "owner@a.test" });
  stripe.subs.set("sub_1", { status: stripeStatus, created: 100 });
  stripe.invoices.set("in_1", { status: "open", subscription: "sub_1" });
}

const orgStatus = () => db.row("organization", "a")!.status;
const subRow = () => db.row("subscription", "s")!;
const claims = () => db.rows("stripeWebhookEvent");

let eventNo = 0;
async function deliver(type: string, object: Row, id = `evt_${++eventNo}`, previous_attributes?: Row) {
  let status = 200;
  let answered!: () => void;
  const done = new Promise<void>((r) => (answered = r));
  const res = {
    status: (code: number) => ((status = code), res),
    json: () => answered(),
    send: () => answered(),
  };
  await webhookHandler({ headers: {}, body: { id, type, data: { object, previous_attributes } } } as never, res as never);
  await done;
  // The number calls are not waited for by the handler.
  for (let i = 0; i < 4; i++) await new Promise((r) => setImmediate(r));
  return status;
}

const meta = { metadata: { organizationId: "a" } };
const checkout = (id?: string, extra: Row = {}) =>
  deliver("checkout.session.completed", { customer: "cus_a", subscription: "sub_1", ...meta, ...extra }, id);
const subEvent = (kind: "created" | "updated" | "deleted", says = "active", id?: string, extra: Row = {}) =>
  deliver(`customer.subscription.${kind}`, { id: "sub_1", status: says, ...meta, ...extra }, id);
const paymentFailed = (id?: string, extra: Row = {}) =>
  deliver("invoice.payment_failed", { id: "in_1", customer: "cus_a", ...extra }, id);

// ── Every organisation status, every event type ─────────────────────────────

const ORGS = ["TRIAL", "ACTIVE", "PAST_DUE", "SUSPENDED", "CANCELED", "PAUSED_NO_CREDIT"];
const all = (status: string) => ORGS.map(() => status);
const onlyOver = (from: string[], to: string) => ORGS.map((o) => (from.includes(o) ? to : o));
/** Every status but SUSPENDED, which no event changes (CAL-071). */
const unsuspended = (to: string) => ORGS.map((o) => (o === "SUSPENDED" ? o : to));

/** event, what Stripe has, then the organisation's status for each of ORGS. */
const MATRIX: [string, string, () => Promise<number>, string[]][] = [
  ["checkout", "active", checkout, unsuspended("ACTIVE")],
  ["checkout", "trialing", checkout, unsuspended("ACTIVE")],
  ["checkout", "past_due", checkout, onlyOver(["ACTIVE", "TRIAL"], "PAST_DUE")],
  ["checkout", "incomplete", checkout, ORGS],
  ["checkout", "canceled", checkout, unsuspended("CANCELED")],
  ["created active", "active", () => subEvent("created"), unsuspended("ACTIVE")],
  ["updated active", "active", () => subEvent("updated"), unsuspended("ACTIVE")],
  ["updated past_due", "past_due", () => subEvent("updated", "past_due"), onlyOver(["ACTIVE", "TRIAL"], "PAST_DUE")],
  ["updated unpaid", "unpaid", () => subEvent("updated", "unpaid"), onlyOver(["ACTIVE", "TRIAL"], "PAST_DUE")],
  ["updated trialing", "trialing", () => subEvent("updated", "trialing"), ORGS],
  ["updated incomplete", "incomplete", () => subEvent("updated", "incomplete"), ORGS],
  ["updated paused", "paused", () => subEvent("updated", "paused"), ORGS],
  ["updated canceled", "canceled", () => subEvent("updated", "canceled"), unsuspended("CANCELED")],
  ["deleted", "canceled", () => subEvent("deleted", "canceled"), unsuspended("CANCELED")],
  // Late events: what Stripe has decides, and only TRIAL and PAST_DUE are lifted.
  ["late updated past_due", "active", () => subEvent("updated", "past_due"), onlyOver(["TRIAL", "PAST_DUE"], "ACTIVE")],
  ["late updated canceled", "active", () => subEvent("updated", "canceled"), onlyOver(["TRIAL", "PAST_DUE"], "ACTIVE")],
  ["late updated active", "canceled", () => subEvent("updated"), unsuspended("CANCELED")],
];

describe.each(MATRIX)("%s, Stripe says %s", (event, stripeStatus, send, expected) => {
  it.each(ORGS.map((org, i) => [org, expected[i]]))("%s organisation ends %s", async (org, to) => {
    seed({ org, stripeStatus });
    expect(await send()).toBe(200);
    expect(orgStatus()).toBe(to);

    const provisions = sent.filter((s) => s === "numbers/provision");
    const pays = stripeStatus === "active" || stripeStatus === "trialing";
    // A number is bought only by a checkout that is paid for, or an event that says active.
    const buys =
      org !== "SUSPENDED" &&
      ((event === "checkout" && pays) || (["created active", "updated active"].includes(event) && stripeStatus === "active"));
    expect(provisions).toHaveLength(buys ? 1 : 0);
    // The number goes 30 days later, by calling-service (D-024).
    expect(sent.filter((s) => s.includes("release"))).toEqual([]);
    expect(sent).not.toContain("paymentFailed");
    const attaches =
      !event.startsWith("checkout") && event !== "deleted" && !["canceled", "incomplete_expired"].includes(stripeStatus);
    expect(stripe.calls.filter((c) => c.startsWith("metered"))).toHaveLength(attaches ? 1 : 0);
  });
});

describe("invoice.payment_failed on each organisation", () => {
  const KEPT = ["SUSPENDED", "CANCELED"];
  it.each(ORGS.filter((o) => !KEPT.includes(o)))("open invoice, %s: PAST_DUE and one email", async (org) => {
    seed({ org });
    expect(await paymentFailed()).toBe(200);
    expect(orgStatus()).toBe("PAST_DUE");
    expect(sent).toEqual(["paymentFailed"]);
  });

  it.each(KEPT)("open invoice, %s: stays, the row follows, and no email (CAL-143)", async (org) => {
    seed({ org });
    expect(await paymentFailed()).toBe(200);
    expect(orgStatus()).toBe(org);
    expect(subRow().status).toBe("PAST_DUE");
    expect(sent).toEqual([]);
  });

  it("open invoice, marked for deletion between the two writes: the organisation isn't touched", async () => {
    seed();
    db.after("subscription", "updateMany", () =>
      void (prisma as any).organization.update({ where: { id: "a" }, data: { gdprDeletedAt: new Date() } }));
    expect(await paymentFailed()).toBe(200);
    expect(orgStatus()).toBe("ACTIVE");
    expect(sent).toEqual([]);
  });

  // The trial expiry worker counts its 14 days from `updatedAt`, so a retry must
  // still match a PAST_DUE organisation.
  it("open invoice on a PAST_DUE organisation: the row is written again", async () => {
    seed({ org: "PAST_DUE", status: "PAST_DUE" });
    const client = prisma as any;
    const real = client.organization;
    const counts: number[] = [];
    client.organization = {
      findUnique: real.findUnique,
      updateMany: async (args: Row) => {
        const result = await real.updateMany(args);
        counts.push(result.count);
        return result;
      },
    };
    try {
      expect(await paymentFailed()).toBe(200);
    } finally {
      delete client.organization;
    }
    expect(counts).toEqual([1]);
  });

  it.each(ORGS)("paid invoice, %s: nothing changes and no email", async (org) => {
    seed({ org });
    stripe.invoices.get("in_1")!.status = "paid";
    const before = db.snapshot().organization;
    expect(await paymentFailed()).toBe(200);
    expect(db.snapshot().organization).toEqual(before);
    expect(subRow().status).toBe("ACTIVE");
    expect(sent).toEqual([]);
  });

  it.each(["SUSPENDED", "CANCELED"])("paid invoice with a PAST_DUE row left over: %s stays", async (org) => {
    seed({ org, status: "PAST_DUE" });
    stripe.invoices.get("in_1")!.status = "paid";
    expect(await paymentFailed()).toBe(200);
    expect(orgStatus()).toBe(org);
    expect(subRow().status).toBe("ACTIVE");
  });

  // Suspended or cancelled while the event is handled: the condition is part of the write.
  it.each(KEPT)("%s saved during the first look at the invoice: stays, no email", async (status) => {
    seed();
    stripe.onRead = () => void (prisma as any).organization.update({ where: { id: "a" }, data: { status } });
    expect(await paymentFailed()).toBe(200);
    expect(orgStatus()).toBe(status);
    expect(sent).toEqual([]);
  });
});

describe("onboarding after a checkout (CAL-255)", () => {
  it.each([
    ["choose_plan", "setup_caller"],
    ["complete", "complete"],
  ])("from %s to %s", async (before, after) => {
    seed({ org: "TRIAL", status: "TRIALING", storedId: null, step: before });
    expect(await checkout()).toBe(200);
    expect(db.row("organization", "a")).toMatchObject({ status: "ACTIVE", onboardingStep: after });
  });
});

describe("an organisation marked for deletion (CAL-070)", () => {
  it.each<[string, () => Promise<number>]>([
    ["checkout", checkout],
    ["created", () => subEvent("created")],
    ["updated", () => subEvent("updated")],
    ["deleted", () => subEvent("deleted", "canceled")],
    ["payment_failed", paymentFailed],
  ])("%s changes no organisation, emails nobody and buys nothing", async (_name, send) => {
    seed({ marked: true, org: "ACTIVE" });
    const before = db.snapshot().organization;
    expect(await send()).toBe(200);
    expect(db.snapshot().organization).toEqual(before);
    expect(sent.filter((s) => s !== "numbers/release")).toEqual([]);
  });

  it.each(["checkout", "updated"])("marked while %s reads Stripe: the organisation is not written", async (kind) => {
    seed({ org: "PAST_DUE" });
    stripe.onRead = () => void (prisma as any).organization.update({ where: { id: "a" }, data: { gdprDeletedAt: new Date() } });
    expect(await (kind === "checkout" ? checkout() : subEvent("updated"))).toBe(200);
    expect(db.row("organization", "a")).toMatchObject({ status: "PAST_DUE", onboardingStep: "choose_plan" });
    // The deletion may have found no subscription to cancel, so the event does it.
    expect(stripe.calls.filter((c) => c.startsWith("cancel"))).toEqual(["cancel sub_1"]);
    expect(db.rows("auditLog").map((r) => r.action)).toEqual(["GDPR_LATE_SUBSCRIPTION_CANCELLED"]);
    expect(sent).toEqual([]);
  });

  it.each([1, 2])("marked during read %i of a failed invoice: nobody is emailed", async (nth) => {
    seed();
    let reads = 0;
    stripe.onRead = () => {
      if (++reads === nth) (prisma as any).organization.update({ where: { id: "a" }, data: { gdprDeletedAt: new Date() } });
    };
    expect(await paymentFailed()).toBe(200);
    expect(reads).toBe(2);
    expect(sent).toEqual([]);
  });
});

// ── Order ───────────────────────────────────────────────────────────────────

describe("the order of events doesn't matter", () => {
  const send = {
    created: () => subEvent("created", "incomplete"),
    updated: () => subEvent("updated", "active"),
    deleted: () => subEvent("deleted", "canceled"),
  };
  const orders = [
    ["created", "updated", "deleted"],
    ["created", "deleted", "updated"],
    ["updated", "created", "deleted"],
    ["updated", "deleted", "created"],
    ["deleted", "created", "updated"],
    ["deleted", "updated", "created"],
  ] as const;

  it.each(orders)("%s, %s, %s: cancelled, as Stripe says", async (...order) => {
    seed({ org: "TRIAL", status: "TRIALING", storedId: null, stripeStatus: "canceled" });
    for (const kind of order) expect(await send[kind]()).toBe(200);
    expect([orgStatus(), subRow().status]).toEqual(["CANCELED", "CANCELED"]);
    expect(sent).not.toContain("numbers/provision");
  });

  it("a state that changes during the first read is written by the second round", async () => {
    seed({ stripeStatus: "past_due" });
    let reads = 0;
    stripe.onRead = () => {
      if (++reads === 2) stripe.subs.get("sub_1")!.status = "canceled";
    };
    expect(await subEvent("updated", "past_due")).toBe(200);
    expect([orgStatus(), subRow().status]).toEqual(["CANCELED", "CANCELED"]);
  });

  const flip = (changes: number) => {
    let reads = 0;
    stripe.onRead = () => {
      reads++;
      if (reads <= changes) stripe.subs.get("sub_1")!.status = reads % 2 ? "active" : "past_due";
    };
  };

  it("a state that stops changing in the fourth round is accepted", async () => {
    seed();
    flip(7);
    expect(await subEvent("updated")).toBe(200);
    expect(stripe.calls.filter((c) => c === "sub sub_1")).toHaveLength(8);
  });

  it("a state that changes on every read: 500 after 4 rounds, no claim, then a redelivery works", async () => {
    seed({ stripeStatus: "past_due" });
    flip(100);
    expect(await subEvent("updated", "active", "evt_flap")).toBe(500);
    expect(stripe.calls.filter((c) => c === "sub sub_1")).toHaveLength(8);
    expect(claims()).toEqual([]);
    expect(sent).toEqual([]);
    expect(stripe.calls.filter((c) => c.startsWith("metered"))).toEqual([]);

    stripe.onRead = undefined;
    stripe.subs.get("sub_1")!.status = "active";
    expect(await subEvent("updated", "active", "evt_flap")).toBe(200);
    expect([orgStatus(), subRow().status]).toEqual(["ACTIVE", "ACTIVE"]);
  });

  it("an invoice paid between the write and the second look: nobody is blocked or emailed", async () => {
    seed();
    let looks = 0;
    stripe.onRead = (call) => {
      if (call === "invoice in_1" && ++looks === 2) stripe.invoices.get("in_1")!.status = "paid";
    };
    expect(await paymentFailed()).toBe(200);
    expect([orgStatus(), subRow().status]).toEqual(["ACTIVE", "ACTIVE"]);
    expect(sent).toEqual([]);
  });

  it("a void invoice changes nothing and sends nothing", async () => {
    seed();
    stripe.invoices.get("in_1")!.status = "void";
    expect(await paymentFailed()).toBe(200);
    expect(orgStatus()).toBe("ACTIVE");
    expect(sent).toEqual([]);
  });

  it("a failed invoice doesn't bring a cancelled subscription back", async () => {
    seed({ org: "CANCELED", status: "CANCELED", stripeStatus: "canceled" });
    expect(await paymentFailed()).toBe(200);
    expect([orgStatus(), subRow().status]).toEqual(["CANCELED", "CANCELED"]);
  });

  it("the email: one admin, the organisation, the link, and the internal token when there is one", async () => {
    const asked: { headers: Row; body: Row }[] = [];
    const recorder = globalThis.fetch;
    vi.stubGlobal("fetch", async (_url: string, init: { headers: Row; body: string }) => {
      asked.push({ headers: init.headers, body: JSON.parse(init.body) });
      return new Response("{}", { status: 200 });
    });
    vi.stubEnv("TENANT_APP_ORIGIN", "https://app.test");
    vi.stubEnv("INTERNAL_SERVICE_TOKEN", "tok");
    try {
      seed();
      db.seed("user", { id: "m", organizationId: "a", role: "MEMBER", email: "member@a.test" });
      db.seed("user", { id: "z", organizationId: "b", role: "ADMIN", email: "owner@b.test" });
      expect(await paymentFailed()).toBe(200);
    } finally {
      vi.unstubAllEnvs();
      vi.stubGlobal("fetch", recorder);
    }
    expect(asked).toEqual([
      {
        headers: { "Content-Type": "application/json", "x-internal-token": "tok" },
        body: { template: "paymentFailed", to: "owner@a.test", organizationId: "a", data: { name: "", billingUrl: "https://app.test/billing" } },
      },
    ]);
  });

  it.each([
    ["fails", async () => Promise.reject(new Error("down"))],
    ["answers 500", async () => new Response("{}", { status: 500 })],
  ])("an email service that %s doesn't make Stripe send the event again", async (_n, answer) => {
    const recorder = globalThis.fetch;
    vi.stubGlobal("fetch", answer);
    try {
      seed();
      expect(await paymentFailed("evt_mail")).toBe(200);
    } finally {
      vi.stubGlobal("fetch", recorder);
    }
    expect(claims()).toHaveLength(1);
    expect(await paymentFailed("evt_mail")).toBe(200);
    expect(sent).toEqual([]);
  });

  it("an invoice of another subscription sends nothing to an overdue organisation either", async () => {
    seed({ org: "PAST_DUE", status: "PAST_DUE" });
    stripe.invoices.get("in_1")!.subscription = "sub_other";
    expect(await paymentFailed()).toBe(200);
    expect(sent).toEqual([]);
  });

  it.each([
    ["by id", "sub_other"],
    ["expanded", { id: "sub_other" }],
    ["none, CAL-144", null],
  ])("an invoice of another subscription (%s) changes no status and sends nothing: the app can't show it", async (_n, subscription) => {
    seed();
    stripe.invoices.get("in_1")!.subscription = subscription;
    expect(await paymentFailed()).toBe(200);
    expect([orgStatus(), subRow().status]).toEqual(["ACTIVE", "ACTIVE"]);
    expect(sent).toEqual([]);
  });

  it("a paid invoice of no subscription doesn't read the stored one again (CAL-144)", async () => {
    seed({ org: "PAST_DUE", status: "PAST_DUE" });
    Object.assign(stripe.invoices.get("in_1")!, { subscription: null, status: "paid" });
    expect(await paymentFailed()).toBe(200);
    expect([orgStatus(), subRow().status]).toEqual(["PAST_DUE", "PAST_DUE"]);
  });
});

describe("the plan (CAL-204)", () => {
  it.each<[string, Row | undefined, string]>([
    ["another price", { items: { data: [{ price: { id: "price_old" } }] } }, "p-pro"],
    ["only a metered price added", { items: { data: [{ price: { id: "price_pro" } }] } }, "p-old"],
    ["items named at a renewal", { current_period_end: 1, items: { data: [{ price: { id: "price_minutes" } }, { price: { id: "price_pro" } }] } }, "p-old"],
    ["the first payment", { status: "incomplete" }, "p-pro"],
    ["a new period", { current_period_end: 1 }, "p-old"],
    ["nothing named", undefined, "p-old"],
  ])("updated with %s", async (_what, before, planId) => {
    seed();
    db.seed("plan", { id: "p-pro", tier: "PRO", stripePriceId: "price_pro" });
    await (prisma as any).subscription.update({ where: { id: "s" }, data: { planId: "p-old" } });
    stripe.subs.get("sub_1")!.items = { data: [{ price: { id: "price_pro" } }, { price: { id: "price_minutes" } }] };
    expect(await deliver("customer.subscription.updated", { id: "sub_1", status: "active", ...meta }, undefined, before)).toBe(200);
    expect(subRow().planId).toBe(planId);
  });
});

// ── Two subscriptions ───────────────────────────────────────────────────────

describe("two subscriptions", () => {
  const second = (status: string, created: number) => stripe.subs.set("sub_2", { status, created });

  it.each<[string, () => Promise<number>]>([
    ["checkout", checkout],
    ["updated", () => subEvent("updated")],
    ["deleted", () => subEvent("deleted", "canceled")],
  ])("%s of the one we don't keep: nothing is written, bought, released or attached", async (name, send) => {
    seed({ storedId: "sub_2", stripeStatus: name === "deleted" ? "canceled" : "active" });
    second("active", 200);
    const before = db.snapshot();
    expect(await send()).toBe(200);
    expect(db.snapshot().organization).toEqual(before.organization);
    expect(db.snapshot().subscription).toEqual(before.subscription);
    expect(sent).toEqual([]);
    expect(stripe.calls.filter((c) => c.startsWith("metered"))).toEqual([]);
    expect(db.rows("auditLog").map((r) => r.action)).not.toContain("billing.checkout.completed");
  });

  it("tells an operator once, however many events arrive", async () => {
    seed({ storedId: "sub_2" });
    second("active", 200);
    await subEvent("updated");
    await subEvent("updated");
    await checkout();
    expect(db.rows("auditLog")).toEqual([
      expect.objectContaining({ action: "billing.two_live_subscriptions", target: "sub_1,sub_2", organizationId: "a" }),
    ]);
  });

  // KNOWN GAP: look-then-create, so events handled at the same moment can each
  // write the row (13 of 20 organisations on real Postgres).
  it.fails("KNOWN GAP: tells an operator once when two events arrive together", async () => {
    seed({ storedId: "sub_2" });
    second("active", 200);
    await Promise.all([subEvent("updated"), subEvent("created")]);
    expect(db.rows("auditLog")).toHaveLength(1);
  });

  it("doesn't write over a subscription that another handler switched to meanwhile", async () => {
    seed();
    second("active", 200);
    // Between our look at the stored one and our write.
    db.after("subscription", "findUnique", () =>
      void (prisma as any).subscription.update({ where: { id: "s" }, data: { stripeSubscriptionId: "sub_2" } }),
    );
    expect(await subEvent("updated")).toBe(200);
    expect(subRow().stripeSubscriptionId).toBe("sub_2");
    expect(stripe.calls.filter((c) => c.startsWith("metered"))).toEqual([]);
  });

  it("switches to the live one when Stripe no longer has the stored one", async () => {
    seed({ storedId: "sub_gone" });
    expect(await subEvent("updated")).toBe(200);
    expect(subRow().stripeSubscriptionId).toBe("sub_1");
  });

  it("answers 500 when the stored one can't be read", async () => {
    seed({ storedId: "sub_2" });
    second("active", 200);
    stripe.onRead = (call) => {
      if (call === "sub sub_2") throw Object.assign(new Error("down"), { code: "api_error" });
    };
    expect(await subEvent("updated")).toBe(500);
    expect(subRow().stripeSubscriptionId).toBe("sub_2");
    expect(claims()).toEqual([]);
  });

  it("an older live one takes over from a newer one that isn't paid for", async () => {
    seed({ storedId: "sub_2", status: "INCOMPLETE" });
    second("incomplete", 200);
    expect(await subEvent("updated")).toBe(200);
    expect(subRow().stripeSubscriptionId).toBe("sub_1");
  });

  it("cancelling the kept one leaves the customer on the other live one, with its number", async () => {
    seed({ storedId: "sub_1", stripeStatus: "canceled" });
    second("active", 50);
    expect(await subEvent("deleted", "canceled")).toBe(200);
    expect(orgStatus()).toBe("ACTIVE");
    expect(subRow()).toMatchObject({ status: "ACTIVE", stripeSubscriptionId: "sub_2" });
    expect(sent).toEqual([]);
  });

  it.each([["another organisation's", { organizationId: "b" }], ["one that isn't ours", {}]])(
    "%s subscription of the same Stripe customer doesn't count",
    async (_what, metadata) => {
      seed({ storedId: "sub_1", stripeStatus: "canceled" });
      stripe.subs.set("sub_2", { status: "active", created: 200, metadata });
      expect(await subEvent("deleted", "canceled")).toBe(200);
      expect(orgStatus()).toBe("CANCELED");
      expect(subRow().stripeSubscriptionId).toBe("sub_1");
    },
  );

  it("of several, a paid one comes before an overdue one, then the newest", async () => {
    seed({ storedId: "sub_1", stripeStatus: "canceled" });
    second("active", 50);
    stripe.subs.set("sub_3", { status: "active", created: 60 });
    stripe.subs.set("sub_4", { status: "past_due", created: 300 });
    expect(await subEvent("deleted", "canceled")).toBe(200);
    expect(subRow().stripeSubscriptionId).toBe("sub_3");
    expect(orgStatus()).toBe("ACTIVE");
  });

  it("switching doesn't bring back a cancelled or suspended organisation", async () => {
    for (const org of ["CANCELED", "SUSPENDED"]) {
      db.reset();
      seed({ org, storedId: "sub_1", stripeStatus: "canceled" });
      second("active", 50);
      expect(await subEvent("deleted", "canceled")).toBe(200);
      expect(orgStatus()).toBe(org);
    }
  });

  it("finds the other one before the customer is stored", async () => {
    seed({ storedId: "sub_1", stripeStatus: "canceled" });
    await (prisma as any).subscription.update({ where: { id: "s" }, data: { stripeCustomerId: null } });
    stripe.subs.get("sub_1")!.customer = "cus_a";
    second("active", 50);
    expect(await subEvent("deleted", "canceled")).toBe(200);
    expect(stripe.calls).toContain("list cus_a");
    expect(subRow().stripeSubscriptionId).toBe("sub_2");
  });

  it("the other one isn't paid for: the customer is cut off", async () => {
    seed({ storedId: "sub_1", stripeStatus: "canceled" });
    second("incomplete", 50);
    expect(await subEvent("deleted", "canceled")).toBe(200);
    expect(orgStatus()).toBe("CANCELED");
    expect(sent).toEqual([]);
  });

  it("the other one ends while we switch: the customer is cut off", async () => {
    seed({ storedId: "sub_1", stripeStatus: "canceled" });
    second("active", 50);
    stripe.onRead = (call) => {
      if (call === "sub sub_2") stripe.subs.get("sub_2")!.status = "canceled";
    };
    expect(await subEvent("deleted", "canceled")).toBe(200);
    expect(orgStatus()).toBe("CANCELED");
  });

  it("an updated event that finds it over attaches the metered items to the other one", async () => {
    seed({ storedId: "sub_1", stripeStatus: "canceled" });
    second("active", 50);
    expect(await subEvent("updated", "active")).toBe(200);
    expect(stripe.calls.filter((c) => c.startsWith("metered"))).toEqual(["metered sub_2"]);
  });

  it("Stripe can't list them: 500, and nobody is cut off", async () => {
    seed({ storedId: "sub_1", stripeStatus: "canceled" });
    stripe.onRead = (call) => {
      if (call.startsWith("list")) throw new Error("down");
    };
    expect(await subEvent("deleted", "canceled")).toBe(500);
    expect(orgStatus()).toBe("ACTIVE");
  });
});

// ── Stripe failing ──────────────────────────────────────────────────────────

describe("a read from Stripe that fails: 500, no claim, and the redelivery does everything once", () => {
  const cases: [string, string, number, () => Promise<number>, Seed, string, string[]][] = [
    ["updated, first read", "sub sub_1", 1, () => subEvent("updated", "active", "evt_f"), { org: "PAST_DUE" }, "ACTIVE", ["numbers/provision"]],
    ["updated, second read", "sub sub_1", 2, () => subEvent("updated", "active", "evt_f"), { org: "PAST_DUE" }, "ACTIVE", ["numbers/provision"]],
    ["checkout, first read", "sub sub_1", 1, () => checkout("evt_f"), { org: "TRIAL" }, "ACTIVE", ["numbers/provision"]],
    ["checkout, second read", "sub sub_1", 2, () => checkout("evt_f"), { org: "TRIAL" }, "ACTIVE", ["numbers/provision"]],
    ["deleted, second read", "sub sub_1", 2, () => subEvent("deleted", "canceled", "evt_f"), { stripeStatus: "canceled" }, "CANCELED", []],
    ["payment_failed, first look", "invoice in_1", 1, () => paymentFailed("evt_f"), {}, "PAST_DUE", ["paymentFailed"]],
    ["payment_failed, second look", "invoice in_1", 2, () => paymentFailed("evt_f"), {}, "PAST_DUE", ["paymentFailed"]],
  ];

  it.each(cases)("%s", async (_name, call, nth, send, start, end, effects) => {
    seed(start);
    let seen = 0;
    stripe.onRead = (c) => {
      if (c === call && ++seen === nth) throw new Error("timeout");
    };
    expect(await send()).toBe(500);
    expect(claims()).toEqual([]);
    expect(sent).toEqual([]);

    expect(await send()).toBe(200);
    expect(orgStatus()).toBe(end);
    expect(sent).toEqual(effects);
    expect(await send()).toBe(200);
    expect(sent).toEqual(effects);
  });

  it("paid after the failed delivery wrote PAST_DUE: the redelivery repairs it", async () => {
    seed();
    let looks = 0;
    stripe.onRead = (c) => {
      if (c === "invoice in_1" && ++looks === 2) throw new Error("timeout");
    };
    expect(await paymentFailed("evt_f")).toBe(500);
    expect(orgStatus()).toBe("PAST_DUE");
    stripe.onRead = undefined;
    stripe.invoices.get("in_1")!.status = "paid";
    expect(await paymentFailed("evt_f")).toBe(200);
    expect([orgStatus(), subRow().status]).toEqual(["ACTIVE", "ACTIVE"]);
    expect(sent).toEqual([]);
  });
});

// ── Odd events ──────────────────────────────────────────────────────────────

describe("events with missing or unknown things", () => {
  it.each<[string, () => Promise<number>]>([
    ["a checkout without an organisation", () => checkout(undefined, { metadata: null })],
    ["a checkout without a subscription", () => checkout(undefined, { subscription: null })],
    ["a subscription without metadata", () => subEvent("updated", "active", undefined, { metadata: undefined })],
    ["a deletion without an organisation", () => subEvent("deleted", "canceled", undefined, { metadata: {} })],
    ["an invoice without a customer", () => paymentFailed(undefined, { customer: null })],
    ["an invoice of an unknown customer", () => paymentFailed(undefined, { customer: "cus_nobody" })],
  ])("%s: 200, and nothing but the claim is written", async (_name, send) => {
    seed();
    const { stripeWebhookEvent: _, ...before } = db.snapshot();
    expect(await send()).toBe(200);
    const { stripeWebhookEvent: __, ...after } = db.snapshot();
    expect(after).toEqual(before);
    expect(stripe.calls).toEqual([]);
    expect(sent).toEqual([]);
  });

  it("client_reference_id is used when a checkout has no metadata", async () => {
    seed({ org: "TRIAL" });
    expect(await checkout(undefined, { metadata: null, client_reference_id: "a" })).toBe(200);
    expect(orgStatus()).toBe("ACTIVE");
  });

  it.each(["checkout", "created", "updated", "deleted"])(
    "%s for an unknown organisation: 500, no claim, no Stripe cancel",
    async (kind) => {
      seed();
      const extra = { metadata: { organizationId: "ghost" } };
      const before = db.snapshot();
      const status = await (kind === "checkout" ? checkout("evt_g", extra) : subEvent(kind as "created", "active", "evt_g", extra));
      expect(status).toBe(500);
      expect(claims()).toEqual([]);
      expect(db.snapshot().organization).toEqual(before.organization);
      expect(db.snapshot().subscription).toEqual(before.subscription);
      expect(stripe.calls.filter((c) => c.startsWith("cancel"))).toEqual([]);
    },
  );

  it.each(["updated", "deleted"] as const)("%s of a subscription Stripe doesn't have: 500, nothing written", async (kind) => {
    seed({ storedId: null });
    stripe.subs.clear();
    expect(await subEvent(kind)).toBe(500);
    expect(subRow().stripeSubscriptionId).toBeNull();
    expect(orgStatus()).toBe("ACTIVE");
  });

  it("an organisation without a subscription row: 500, to be delivered again", async () => {
    seed();
    db.seed("organization", { id: "b", status: "TRIAL", gdprDeletedAt: null });
    expect(await subEvent("updated", "active", undefined, { metadata: { organizationId: "b" } })).toBe(500);
    expect(db.row("organization", "b")!.status).toBe("TRIAL");
    expect(claims()).toEqual([]);
  });
});

// ── The claim ───────────────────────────────────────────────────────────────

describe("the claim on an event", () => {
  it("a payment email goes out once, also when saving the event fails first (CAL-166)", async () => {
    seed();
    db.failOnce("stripeWebhookEvent", "updateMany");
    // The first claim is an insert; the failure hits the save at the end.
    expect(await paymentFailed("evt_once")).toBe(500);
    expect(sent).toEqual([]);
    expect(await paymentFailed("evt_once")).toBe(200);
    expect(await paymentFailed("evt_once")).toBe(200);
    expect(sent).toEqual(["paymentFailed"]);
  });

  it("a delivery that lost its claim leaves the payment email to the other one", async () => {
    seed();
    stripe.onRead = () =>
      void (prisma as any).stripeWebhookEvent.update({ where: { id: "evt_lost" }, data: { receivedAt: new Date(0) } });
    expect(await paymentFailed("evt_lost")).toBe(200);
    expect(sent).toEqual([]);
  });

  it.each<[string, () => Promise<number>]>([
    ["checkout.session.completed", () => checkout("evt_c")],
    ["customer.subscription.created", () => subEvent("created", "active", "evt_c")],
    ["customer.subscription.updated", () => subEvent("updated", "active", "evt_c")],
    ["customer.subscription.deleted", () => subEvent("deleted", "canceled", "evt_c")],
    ["invoice.payment_failed", () => paymentFailed("evt_c")],
  ])("%s is recorded, finished, and not run again", async (type, send) => {
    seed({ stripeStatus: type.endsWith("deleted") ? "canceled" : "active" });
    expect(await send()).toBe(200);
    expect(claims()).toEqual([expect.objectContaining({ id: "evt_c", type, processedAt: expect.any(Date) })]);
    const effects = [...sent];
    stripe.calls.length = 0;
    expect(await send()).toBe(200);
    expect(stripe.calls).toEqual([]);
    expect(sent).toEqual(effects);
  });

  /** While the handler reads Stripe, another delivery takes the claim over. */
  const takenOver = () => {
    const theirs = new Date(Date.now() + 5);
    stripe.onRead = () =>
      void (prisma as any).stripeWebhookEvent.update({ where: { id: "evt_t" }, data: { receivedAt: theirs } });
    return theirs;
  };

  it("an earlier owner that finishes doesn't complete the new claim", async () => {
    seed();
    const theirs = takenOver();
    expect(await subEvent("updated", "active", "evt_t")).toBe(200);
    expect(claims()).toEqual([expect.objectContaining({ receivedAt: theirs })]);
    expect(claims()[0].processedAt ?? null).toBeNull();
  });

  it("an earlier owner that fails doesn't remove the new claim", async () => {
    seed();
    const theirs = takenOver();
    const take = stripe.onRead!;
    stripe.onRead = (c) => {
      take(c);
      throw new Error("down");
    };
    expect(await subEvent("updated", "active", "evt_t")).toBe(500);
    expect(claims()).toEqual([expect.objectContaining({ id: "evt_t", receivedAt: theirs })]);
  });

  it("a release leaves a claim that is already processed", async () => {
    seed();
    const at = new Date();
    db.seed("stripeWebhookEvent", { id: "evt_p", receivedAt: at, processedAt: at });
    const { releaseClaim } = await import("../lib/webhookEvents.js");
    await releaseClaim("evt_p", at);
    expect(claims()).toHaveLength(1);
  });

  it("an old processed event is not taken over", async () => {
    seed();
    const old = new Date(Date.now() - 24 * 60 * 60_000);
    db.seed("stripeWebhookEvent", { id: "evt_old", receivedAt: old, processedAt: old });
    expect(await subEvent("updated", "active", "evt_old")).toBe(200);
    expect(stripe.calls).toEqual([]);
  });

  it("answers 500 when the claim can't be saved, and runs nothing", async () => {
    seed();
    db.failOnce("stripeWebhookEvent", "createMany");
    expect(await subEvent("updated")).toBe(500);
    expect(stripe.calls).toEqual([]);
  });

  it("when completing fails: 500, the claim is removed and the event runs again", async () => {
    seed({ org: "PAST_DUE" });
    db.failOnce("stripeWebhookEvent", "updateMany");
    expect(await subEvent("updated", "active", "evt_u")).toBe(500);
    expect(claims()).toEqual([]);
    expect(await subEvent("updated", "active", "evt_u")).toBe(200);
  });

  it("when removing the claim fails too: 409 until it is 10 minutes old", async () => {
    seed();
    db.failOnce("stripeWebhookEvent", "deleteMany");
    stripe.onRead = () => {
      stripe.onRead = undefined;
      throw new Error("down");
    };
    expect(await subEvent("updated", "active", "evt_k")).toBe(500);
    expect(await subEvent("updated", "active", "evt_k")).toBe(409);
    await (prisma as any).stripeWebhookEvent.update({
      where: { id: "evt_k" },
      data: { receivedAt: new Date(Date.now() - 11 * 60_000) },
    });
    expect(await subEvent("updated", "active", "evt_k")).toBe(200);
  });
});

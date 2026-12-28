/**
 * CAL-125, D-025 — cancelling at Stripe what a customer who is overdue for 14 days
 * still has there. Real route, service and status sync on the shared fake
 * database; Stripe's answers are faked.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { prisma } from "@callora/shared";
import internalRouter from "../routes/internal.js";

type Sub = { status: string; customer?: string; created?: number; metadata?: { organizationId?: string } };
const stripe = vi.hoisted(() => ({
  subs: new Map<string, any>(),
  cancelled: [] as string[],
  fail: new Set<string>(),
  onList: undefined as undefined | (() => void),
  onCancel: undefined as undefined | ((id: string) => void),
}));

vi.mock("../../../../shared/src/prisma/index", async () => ({
  default: (await vi.importActual<any>("../../../../tests/_helpers/fake-org-db")).fakeOrgDb(),
}));
vi.mock("@callora/shared", async () => ({
  ...(await vi.importActual<object>("@callora/shared")),
  prisma: (await vi.importActual<any>("../../../../tests/_helpers/fake-org-db")).fakeOrgDb(),
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  reportError: vi.fn(),
}));
vi.mock("../services/stripe.js", () => {
  const refuse = (call: string) => {
    if (stripe.fail.has(call)) throw Object.assign(new Error("STRIPE TEXT"), { type: "StripeAPIError" });
  };
  const json = (id: string) => ({ id, created: 1, current_period_end: 1_900_000_000, items: { data: [] }, ...stripe.subs.get(id) });
  return {
    reportUsage: vi.fn(),
    clearMeterItemCacheForOrg: vi.fn(),
    stripeErrorForLog: (e: { type?: string }) => ({ type: e?.type }),
    listOpenSubscriptions: async (customer: string) => {
      refuse("list");
      stripe.onList?.();
      return [...stripe.subs].filter(([, s]) => s.customer === customer && s.status !== "canceled").map(([id]) => json(id));
    },
    retrieveSubscription: async (id: string) => {
      refuse("retrieve");
      if (!stripe.subs.has(id)) throw Object.assign(new Error("missing"), { code: "resource_missing" });
      return json(id);
    },
    cancelSubscription: async (id: string, comment: string) => {
      stripe.onCancel?.(id);
      refuse(`cancel ${id}`);
      stripe.cancelled.push(id);
      Object.assign(stripe.subs.get(id), { status: "canceled", cancellation_details: { comment } });
      if (stripe.fail.has(`answer ${id}`)) throw new Error("connection lost");
      return { cancelledNow: true, comment };
    },
  };
});

type Row = Record<string, any>;
const db = prisma as unknown as {
  writes: string[];
  reset(): void;
  seed(model: string, row: Row): void;
  row(model: string, id: string): Row | undefined;
  rows(model: string): Row[];
  failOnce(model: string, op: string): void;
};
const DAY = 86_400_000;

let server: Server;
beforeAll(async () => {
  server = express().use(express.json()).use("/internal", internalRouter).listen(0, "127.0.0.1");
  await new Promise((done) => server.once("listening", done));
});
afterAll(() => void server.close());

const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
beforeEach(() => {
  db.reset();
  stripe.subs.clear();
  stripe.cancelled.length = 0;
  stripe.fail.clear();
  stripe.onList = stripe.onCancel = undefined;
  logged.mockClear();
});

const seed = (org: Row = {}, sub: Row | null = {}) => {
  const subscription = sub && { id: "row", organizationId: "a", status: "PAST_DUE", planId: "p", stripeSubscriptionId: "sub_a", stripeCustomerId: "cus_a", ...sub };
  db.seed("organization", { id: "a", status: "PAST_DUE", gdprDeletedAt: null, updatedAt: new Date(Date.now() - 15 * DAY), ...org });
  if (subscription) db.seed("subscription", subscription);
};
const atStripe = (id: string, sub: Sub) => void stripe.subs.set(id, { customer: "cus_a", metadata: { organizationId: "a" }, ...sub });
const ask = async (body: unknown = { orgId: "a" }) => {
  const { port } = server.address() as AddressInfo;
  const res = await fetch(`http://127.0.0.1:${port}/internal/overdue/cancel-subscription`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as Row };
};
const cancelled = { status: 200, body: { result: "cancelled" } };

describe("overdue for 14 days", () => {
  it.each(["past_due", "unpaid", "paused"])("%s at Stripe: cancelled, recorded once, and safe to repeat", async (status) => {
    seed();
    atStripe("sub_a", { status });
    expect(await ask()).toEqual(cancelled);
    expect(await ask()).toEqual(cancelled);
    expect(stripe.cancelled).toEqual(["sub_a"]);
    expect(db.rows("auditLog").map((r) => [r.action, r.organizationId, r.target])).toEqual([
      ["billing.subscription.cancelled_overdue", "a", "sub_a"],
    ]);
    // Closing the account is the caller's job.
    expect(db.row("organization", "a")!.status).toBe("PAST_DUE");
  });

  it("everything that customer still has is cancelled, and nothing of another organisation's", async () => {
    seed();
    atStripe("sub_a", { status: "past_due" });
    atStripe("sub_second", { status: "unpaid" });
    atStripe("sub_by_hand", { status: "past_due", metadata: {} });
    atStripe("sub_other_org", { status: "past_due", metadata: { organizationId: "b" } });
    atStripe("sub_other_customer", { status: "past_due", customer: "cus_b" });
    expect(await ask()).toEqual(cancelled);
    // The stored one last: Stripe's event for it closes the account.
    expect(stripe.cancelled).toEqual(["sub_second", "sub_by_hand", "sub_a"]);
  });

  it("the stored one is found without a stored customer", async () => {
    seed({}, { stripeCustomerId: null });
    atStripe("sub_a", { status: "past_due" });
    expect(await ask()).toEqual(cancelled);
    expect(stripe.cancelled).toEqual(["sub_a"]);
  });

  it.each<[string, () => void]>([
    ["no subscription row", () => seed({}, null)],
    ["an expired trial that never paid", () => seed({}, { stripeSubscriptionId: null, stripeCustomerId: null })],
    ["one that is over already", () => { seed(); atStripe("sub_a", { status: "canceled" }); }],
  ])("%s: nothing to cancel, so it may be closed", async (_name, arrange) => {
    arrange();
    expect(await ask()).toEqual(cancelled);
    expect(stripe.cancelled).toEqual([]);
    expect(db.rows("auditLog")).toEqual([]);
  });

  it("paid at Stripe, but the news never arrived: not cancelled, and let in again", async () => {
    seed();
    atStripe("sub_a", { status: "active" });
    expect(await ask()).toEqual({ status: 200, body: { result: "paid" } });
    expect(stripe.cancelled).toEqual([]);
    expect(db.row("organization", "a")!.status).toBe("ACTIVE");
    expect(db.row("subscription", "row")!.status).toBe("ACTIVE");
  });

  it.each<[string, () => void]>([
    ["a trial at Stripe", () => atStripe("sub_a", { status: "trialing" })],
    ["one made by hand", () => { atStripe("sub_a", { status: "past_due" }); atStripe("sub_hand", { status: "active", metadata: {} }); }],
    ["one older than the stored one", () => { atStripe("sub_a", { status: "past_due", created: 5 }); atStripe("sub_old", { status: "active", created: 1 }); }],
  ])("%s that opens nothing here: not cancelled, and an operator is told once", async (name, arrange) => {
    seed();
    arrange();
    expect((await ask()).body).toEqual({ result: "paid" });
    expect((await ask()).body).toEqual({ result: "paid" });
    expect(stripe.cancelled).toEqual([]);
    const told = db.rows("auditLog").filter((r) => r.action === "billing.overdue.paid_but_locked_out");
    if (db.row("organization", "a")!.status === "PAST_DUE") expect(told).toHaveLength(1);
    else expect([name, told]).toEqual(["one older than the stored one", []]);
  });

  it("a paid one never reopens an account that is closed meanwhile", async () => {
    seed();
    atStripe("sub_a", { status: "active" });
    stripe.onList = () => void prisma.organization.update({ where: { id: "a" }, data: { status: "CANCELED" } });
    await ask();
    expect(db.row("organization", "a")!.status).toBe("CANCELED");
  });

  it("a checkout whose events were all lost is found through the top-up's customer", async () => {
    seed({}, { stripeSubscriptionId: null, stripeCustomerId: null });
    db.seed("tenantProvisioning", { id: "tp", organizationId: "a", stripeCustomerId: "cus_a" });
    atStripe("sub_a", { status: "active" });
    expect((await ask()).body).toEqual({ result: "paid" });
    expect(db.row("organization", "a")!.status).toBe("ACTIVE");
  });

  it("suspended while Stripe is asked: nothing is cancelled", async () => {
    seed();
    atStripe("sub_a", { status: "past_due" });
    stripe.onList = () => void prisma.organization.update({ where: { id: "a" }, data: { status: "SUSPENDED" } });
    expect((await ask()).body).toEqual({ result: "not_overdue" });
    expect(stripe.cancelled).toEqual([]);
  });

  it("another one fails: the stored one is left, so that the job comes back", async () => {
    seed();
    atStripe("sub_a", { status: "past_due" });
    atStripe("sub_hand", { status: "past_due", metadata: {} });
    stripe.fail.add("cancel sub_hand");
    expect((await ask()).status).toBe(502);
    expect(stripe.cancelled).toEqual([]);
  });

  it("the answer to a cancellation is lost: recorded by the next run", async () => {
    seed();
    atStripe("sub_a", { status: "past_due" });
    stripe.fail.add("answer sub_a");
    expect((await ask()).status).toBe(502);
    expect(db.rows("auditLog")).toEqual([]);
    expect(await ask()).toEqual(cancelled);
    expect(db.rows("auditLog").map((r) => r.target)).toEqual(["sub_a"]);
  });

  it.each([null, "cus_a"])("a stored one that Stripe doesn't know, or can't look up (customer %s): 502", async (stripeCustomerId) => {
    seed({}, { stripeCustomerId });
    expect((await ask()).status).toBe(502);
    atStripe("sub_a", { status: "past_due", customer: "elsewhere" });
    stripe.fail.add("retrieve");
    expect((await ask()).status).toBe(502);
    expect(stripe.cancelled).toEqual([]);
  });

  it("one paid and one overdue: neither is cancelled", async () => {
    seed();
    atStripe("sub_a", { status: "past_due" });
    atStripe("sub_new", { status: "active" });
    expect((await ask()).body).toEqual({ result: "paid" });
    expect(stripe.cancelled).toEqual([]);
  });

  it("a first payment that is still open: not cancelled today", async () => {
    seed();
    atStripe("sub_a", { status: "past_due" });
    atStripe("sub_new", { status: "incomplete" });
    expect((await ask()).body).toEqual({ result: "paying" });
    expect(stripe.cancelled).toEqual([]);
  });

  it.each(["list", "cancel sub_a"])("Stripe fails (%s): 502, so nobody is closed", async (call) => {
    seed();
    atStripe("sub_a", { status: "past_due" });
    stripe.fail.add(call);
    expect(await ask()).toEqual({ status: 502, body: { error: "cancel_failed" } });
    expect(JSON.stringify(logged.mock.calls)).not.toContain("STRIPE TEXT");
    expect(db.writes).toEqual([]);
  });

  it("a record that can't be written doesn't undo the cancellation", async () => {
    seed();
    atStripe("sub_a", { status: "past_due" });
    db.failOnce("auditLog", "create");
    expect(await ask()).toEqual(cancelled);
  });
});

describe("anyone else: Stripe isn't asked and nothing changes", () => {
  it.each<[string, Row]>([
    ["overdue for 13 days", { updatedAt: new Date(Date.now() - 13 * DAY) }],
    ["active", { status: "ACTIVE" }],
    ["suspended by an operator", { status: "SUSPENDED" }],
    ["closed already", { status: "CANCELED" }],
    ["being deleted", { gdprDeletedAt: new Date() }],
  ])("%s", async (_name, org) => {
    seed(org);
    atStripe("sub_a", { status: "past_due" });
    stripe.fail.add("list");
    expect(await ask()).toEqual({ status: 200, body: { result: "not_overdue" } });
    expect([stripe.cancelled, db.writes]).toEqual([[], []]);
  });

  it("unknown", async () => {
    expect((await ask({ orgId: "ghost" })).body).toEqual({ result: "not_overdue" });
  });

  it.each([{}, { orgId: "" }, { orgId: { not: "x" } }])("%j: 400", async (body) => {
    expect((await ask(body)).status).toBe(400);
  });
});

describe("a free trial's payment (CAL-076)", () => {
  const find = async (body: unknown = { orgId: "a" }) => {
    const { port } = server.address() as AddressInfo;
    const res = await fetch(`http://127.0.0.1:${port}/internal/trial/payment`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: res.status, result: ((await res.json()) as Row).result };
  };
  const trial = (org: Row = {}, sub: Row = {}) => seed({ status: "TRIAL", onboardingStep: "complete", ...org }, { status: "TRIALING", stripeSubscriptionId: null, ...sub });

  it.each(["TRIAL", "PAST_DUE"])("%s, paid but the event never came: opened, with the plan and one audit row", async (status) => {
    trial({ status });
    db.seed("plan", { id: "pro", tier: "PRO", stripePriceId: "price_pro" });
    atStripe("sub_new", { status: "active", items: { data: [{ price: { id: "price_pro" } }] } } as Sub);
    expect(await find()).toEqual({ status: 200, result: "paid" });
    expect(db.row("organization", "a")).toMatchObject({ status: "ACTIVE", onboardingStep: "complete" });
    expect(db.row("subscription", "row")).toMatchObject({ status: "ACTIVE", stripeSubscriptionId: "sub_new", planId: "pro" });
    expect(await find()).toEqual({ status: 200, result: "not_trial" });
    expect(db.rows("auditLog").filter((r) => r.action === "billing.trial.payment_found")).toHaveLength(1);
  });

  it.each<[string, string, () => void]>([
    ["nothing at Stripe", "unpaid", () => trial()],
    ["never been to the payment page", "unpaid", () => trial({}, { stripeCustomerId: null })],
    ["a payment still open", "paying", () => { trial(); atStripe("sub_new", { status: "incomplete" }); }],
    ["another organisation's subscription", "unpaid", () => { trial(); atStripe("sub_b", { status: "active", metadata: { organizationId: "b" } }); }],
    ["being deleted", "not_trial", () => { trial({ gdprDeletedAt: new Date() }); atStripe("sub_new", { status: "active" }); }],
    ["suspended", "not_trial", () => { trial({ status: "SUSPENDED" }); atStripe("sub_new", { status: "active" }); }],
    ["a customer who owes money", "not_trial", () => { seed(); atStripe("sub_a", { status: "active" }); }],
  ])("%s: %s, and nothing changes", async (_name, result, arrange) => {
    arrange();
    const before = db.row("organization", "a")!.status;
    expect(await find()).toEqual({ status: 200, result });
    expect(db.row("organization", "a")!.status).toBe(before);
    expect(db.rows("auditLog")).toEqual([]);
  });

  it("one made by hand counts as paid, but opens nothing", async () => {
    trial();
    atStripe("sub_hand", { status: "active", metadata: {} });
    expect((await find()).result).toBe("paid");
    expect(db.row("organization", "a")!.status).toBe("TRIAL");
  });

  it("Stripe fails: 502 without its text; a bad body: 400", async () => {
    trial();
    stripe.fail.add("list");
    expect(await find()).toEqual({ status: 502, result: undefined });
    expect(JSON.stringify(logged.mock.calls)).not.toContain("STRIPE TEXT");
    expect((await find({ orgId: { not: "a" } })).status).toBe(400);
  });

  it("the customer that a card was saved with counts too, and a subscription that was never finished", async () => {
    trial({}, { status: "INCOMPLETE", stripeCustomerId: null });
    db.seed("tenantProvisioning", { id: "prov", organizationId: "a", stripeCustomerId: "cus_a" });
    atStripe("sub_new", { status: "active" });
    expect((await find()).result).toBe("paid");
    expect(db.row("organization", "a")!.status).toBe("ACTIVE");
  });

  it("deleted while Stripe is asked: cancelled and recorded once, not opened", async () => {
    trial();
    atStripe("sub_new", { status: "active" });
    stripe.onList = () => void prisma.organization.update({ where: { id: "a" }, data: { gdprDeletedAt: new Date() } });
    expect((await find()).result).toBe("not_trial");
    expect([db.row("organization", "a")!.status, stripe.cancelled]).toEqual(["TRIAL", ["sub_new"]]);
    expect(db.rows("auditLog").map((r) => r.action)).toEqual(["GDPR_LATE_SUBSCRIPTION_CANCELLED"]);
  });

  it("closed by an operator while Stripe is asked: stays closed", async () => {
    trial();
    atStripe("sub_new", { status: "active" });
    stripe.onList = () => void prisma.organization.update({ where: { id: "a" }, data: { status: "CANCELED" } });
    expect((await find()).result).toBe("paid");
    expect(db.row("organization", "a")!.status).toBe("CANCELED");
  });

  it("a paused trial is never cancelled as overdue", async () => {
    trial({ status: "PAST_DUE" });
    expect((await ask()).body).toEqual({ result: "not_overdue" });
  });
});

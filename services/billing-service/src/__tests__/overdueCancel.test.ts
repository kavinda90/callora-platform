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

type Sub = { status: string; customer?: string; metadata?: { organizationId?: string } };
const stripe = vi.hoisted(() => ({
  subs: new Map<string, any>(),
  cancelled: [] as string[],
  fail: new Set<string>(),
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
      return [...stripe.subs].filter(([, s]) => s.customer === customer && s.status !== "canceled").map(([id]) => json(id));
    },
    retrieveSubscription: async (id: string) => {
      refuse("retrieve");
      if (!stripe.subs.has(id)) throw Object.assign(new Error("missing"), { code: "resource_missing" });
      return json(id);
    },
    cancelSubscription: async (id: string) => {
      refuse(`cancel ${id}`);
      stripe.cancelled.push(id);
      stripe.subs.get(id).status = "canceled";
      return { cancelledNow: true, comment: null };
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
    expect([...stripe.cancelled].sort()).toEqual(["sub_a", "sub_by_hand", "sub_second"]);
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
    ["one that Stripe doesn't have", () => seed()],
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

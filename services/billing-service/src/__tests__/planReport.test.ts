/** CAL-207 — who has another plan than they pay for. It reports and changes nothing. */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { prisma } from "@callora/shared";
import { planReportWorker } from "../workers/planReportWorker.js";

type Row = Record<string, any>;
const h = vi.hoisted(() => ({ subs: [] as Row[], afterList: () => undefined as void, fails: null as unknown, logged: [] as unknown[] }));
vi.mock("@callora/shared", async () => {
  const log = (...args: unknown[]) => void h.logged.push(args);
  return {
    prisma: (await vi.importActual<any>("../../../../tests/_helpers/fake-org-db")).fakeOrgDb(),
    logger: { info: log, warn: log, error: log },
  };
});
vi.mock("../services/stripe.js", () => ({
  stripeErrorForLog: (err: { type?: string }) => ({ type: err.type }),
  retrieveSubscription: undefined,
  listOpenSubscriptions: undefined,
  clearMeterItemCacheForOrg: undefined,
  ensureStripe: async () => ({
    subscriptions: {
      async *list() {
        if (h.fails) throw h.fails;
        const page = structuredClone(h.subs.filter((s) => s.status !== "canceled"));
        h.afterList();
        yield* page;
      },
      retrieve: async (id: string) => {
        const sub = h.subs.find((s) => s.id === id);
        if (!sub) throw Object.assign(new Error("No such subscription"), { code: "resource_missing" });
        return structuredClone(sub);
      },
    },
  }),
}));

const db = prisma as unknown as {
  reset(): void;
  seed(model: string, ...rows: Row[]): void;
  rows(model: string): Row[];
  writes: string[];
};
const NOW = Date.UTC(2027, 0, 20, 5, 40);
const ago = (hours: number) => NOW / 1000 - hours * 3600;
const run = () => planReportWorker(NOW);

/** Customer `org` has the plan `has` and pays `price`. */
function customer(org: string, has: string, price: string | string[], sub: Row = {}, row: Row = {}, gdprDeletedAt: Date | null = null) {
  db.seed("organization", { id: org, name: org, gdprDeletedAt });
  db.seed("subscription", { id: `row-${org}`, organizationId: org, planId: has, stripeSubscriptionId: `sub_${org}`, status: "ACTIVE", ...row });
  h.subs.push({
    id: `sub_${org}`, status: "active", created: ago(500), current_period_start: ago(100), metadata: { organizationId: org },
    items: { data: [price].flat().map((id) => ({ price: { id } })) }, ...sub,
  });
}
const found = () => db.rows("auditLog").map((r) => [r.organizationId, r.metadata]);

beforeEach(() => {
  db.reset();
  h.subs = [];
  h.logged = [];
  h.fails = null;
  h.afterList = () => undefined;
  for (const tier of ["STARTER", "PRO"]) db.seed("plan", { id: tier, tier, stripePriceId: `price_${tier}` });
});

describe("the daily plan report", () => {
  it("finds a customer with another plan than they pay for, and changes only the audit log", async () => {
    customer("same", "PRO", ["price_PRO", "price_metered"]);
    customer("more", "PRO", "price_STARTER");
    const rows = structuredClone(db.rows("subscription"));
    db.writes.length = 0;
    expect(await run()).toEqual({ checked: 2, different: 1, added: 1 });
    expect(found()).toEqual([["more", { kind: "other_plan", has: "PRO", pays: "STARTER" }]]);
    expect(db.writes).toEqual(["auditLog.create"]);
    expect(db.rows("subscription")).toEqual(rows);
  });

  it("says it once, and again when it is another difference", async () => {
    customer("a", "PRO", "price_STARTER");
    await run();
    expect((await run()).added).toBe(0);
    h.subs[0].items.data[0].price.id = "price_old";
    expect((await run()).added).toBe(1);
    expect(found().at(-1)).toEqual(["a", { kind: "unknown_price", has: "PRO", priceIds: ["price_old"] }]);
  });

  it("says it again after a month", async () => {
    customer("a", "PRO", "price_STARTER");
    db.seed("auditLog", { organizationId: "a", action: "billing.plan_mismatch", target: "sub_a", metadata: { kind: "other_plan", has: "PRO", pays: "STARTER" }, createdAt: new Date(NOW - 31 * 24 * 3600_000) });
    expect((await run()).added).toBe(1);
  });

  it("finds a deleted customer who still pays", async () => {
    customer("a", "PRO", "price_PRO", {}, {}, new Date(NOW));
    await run();
    expect(found()).toEqual([["a", { kind: "deleted_customer_pays" }]]);
  });

  it.each(["CANCELED", "INCOMPLETE"])("finds one who pays and is stored as %s", async (status) => {
    customer("a", "PRO", "price_PRO", {}, { status });
    await run();
    expect(found()).toEqual([["a", { kind: "pays_without_access", status }]]);
  });

  it("the same prices in another order are the same difference", async () => {
    customer("a", "PRO", ["price_x", "price_y"]);
    await run();
    h.subs[0].items.data.reverse();
    expect((await run()).added).toBe(0);
  });

  it("knows a subscription without our metadata by its customer", async () => {
    customer("a", "PRO", "price_PRO", { customer: "cus_a" }, { stripeCustomerId: "cus_a" });
    h.subs.push({ ...structuredClone(h.subs[0]), id: "sub_second", metadata: {} });
    await run();
    expect(db.rows("auditLog")).toMatchObject([{ organizationId: "a", target: "sub_second" }]);
  });

  it("reports nobody when Stripe has none of our subscriptions: that is the wrong key", async () => {
    customer("a", "PRO", "price_PRO");
    customer("b", "PRO", "price_PRO");
    h.subs = [];
    await expect(run()).rejects.toThrow("plan report failed");
    expect(db.rows("auditLog")).toEqual([]);
  });

  it("finds one who pays for a subscription that we haven't stored", async () => {
    customer("a", "PRO", "price_PRO");
    h.subs.push({ ...structuredClone(h.subs[0]), id: "sub_second" });
    await run();
    expect(db.rows("auditLog")).toMatchObject([{ organizationId: "a", target: "sub_second", metadata: { kind: "subscription_not_stored" } }]);
  });

  it.each([
    ["canceled", "canceled"],
    [null, "missing"],
  ])("finds one we count as running that is %s at Stripe", async (status, kind) => {
    customer("a", "PRO", "price_PRO", { status });
    if (!status) h.subs = [];
    await run();
    expect(found()).toEqual([["a", { kind: "not_running_at_stripe", status: kind }]]);
  });

  it.each<[string, Row, Row]>([
    ["bought or renewed within the hour", { current_period_start: ago(0.5) }, {}],
    ["not paid for yet", { status: "incomplete" }, { status: "INCOMPLETE" }],
    ["cancelled on both sides", { status: "canceled" }, { status: "CANCELED" }],
    ["a plan given without a subscription", { status: "canceled" }, { stripeSubscriptionId: null }],
  ])("leaves out: %s", async (_name, sub, row) => {
    customer("a", "PRO", "price_STARTER", sub, row);
    expect((await run()).different).toBe(0);
  });

  it("leaves out a subscription that isn't of a customer of ours", async () => {
    customer("a", "PRO", "price_PRO");
    h.subs.push({ ...structuredClone(h.subs[0]), id: "sub_other", metadata: {} });
    expect(await run()).toMatchObject({ checked: 1, different: 0 });
  });

  it("looks again before it says so: a change that arrives meanwhile isn't a difference", async () => {
    customer("a", "PRO", "price_STARTER");
    h.afterList = () => void (h.subs[0].items.data[0].price.id = "price_PRO");
    expect((await run()).different).toBe(0);
  });

  it("fails without Stripe's text when Stripe can't be read", async () => {
    h.fails = Object.assign(new Error("private text"), { type: "StripeAuthenticationError" });
    await expect(run()).rejects.toThrow(/^plan report failed$/);
    expect(JSON.stringify(h.logged)).not.toContain("private text");
    expect(db.rows("auditLog")).toEqual([]);
  });
});

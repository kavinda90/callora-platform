/** CAL-026 — what Stripe says now decides, and what a sync may do to an organisation. */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { prisma, logger } from "@callora/shared";
import { syncSubscription, type Activation } from "../lib/subscriptionSync.js";

const stripe = vi.hoisted(() => ({
  subs: new Map<string, { status: string; created: number; items?: object }>(),
  /** Run once, after the next read, before the reader goes on. */
  afterRead: null as null | (() => Promise<void>),
}));
vi.mock("@callora/shared", async () => ({
  prisma: (
    await vi.importActual<{ fakeOrgDb: () => unknown }>("../../../../tests/_helpers/fake-org-db")
  ).fakeOrgDb(),
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("../services/stripe.js", () => ({
  clearMeterItemCacheForOrg: vi.fn(),
  listOpenSubscriptions: async () => [],
  retrieveSubscription: async (id: string) => {
    const sub = stripe.subs.get(id);
    if (!sub) throw Object.assign(new Error("missing"), { code: "resource_missing" });
    const read = { id, current_period_end: 1_900_000_000, ...sub };
    const hook = stripe.afterRead;
    stripe.afterRead = null;
    await hook?.();
    return read;
  },
}));

const db = prisma as unknown as {
  reset(): void;
  seed(model: string, row: object): void;
  rows(model: string): Array<Record<string, unknown>>;
  after(model: string, op: string, fn: () => void): void;
  failOnce(model: string, op: string): void;
};

function seed(orgStatus: string, storedId: string | null = "sub_1") {
  db.seed("organization", { id: "a", status: orgStatus, gdprDeletedAt: null });
  db.seed("subscription", { id: "s", organizationId: "a", status: "ACTIVE", stripeSubscriptionId: storedId });
}
const org = () => db.rows("organization")[0].status;
const row = () => db.rows("subscription")[0];

beforeEach(() => {
  db.reset();
  stripe.subs.clear();
  stripe.afterRead = null;
  vi.mocked(logger.error).mockClear();
});

describe("syncSubscription: the organisation", () => {
  it.each<[string, string, Activation, string]>([
    ["SUSPENDED", "active", "none", "SUSPENDED"],
    ["CANCELED", "active", "none", "CANCELED"],
    ["SUSPENDED", "active", "active", "SUSPENDED"],
    ["SUSPENDED", "active", "checkout", "SUSPENDED"],
    ["SUSPENDED", "trialing", "checkout", "SUSPENDED"],
    ["SUSPENDED", "canceled", "none", "SUSPENDED"],
    ["CANCELED", "active", "active", "ACTIVE"],
    ["PAST_DUE", "active", "none", "ACTIVE"],
    ["ACTIVE", "past_due", "none", "PAST_DUE"],
    ["SUSPENDED", "past_due", "none", "SUSPENDED"],
    ["CANCELED", "past_due", "checkout", "CANCELED"],
    ["ACTIVE", "canceled", "active", "CANCELED"],
    ["SUSPENDED", "incomplete", "checkout", "SUSPENDED"],
    ["SUSPENDED", "trialing", "active", "SUSPENDED"],
  ])("%s, Stripe says %s, event activation %s: %s", async (from, stripeStatus, activation, to) => {
    seed(from);
    stripe.subs.set("sub_1", { status: stripeStatus, created: 1 });
    await syncSubscription("a", "sub_1", activation);
    expect(org()).toBe(to);
  });
});

describe("syncSubscription: the plan (CAL-204)", () => {
  const price = (...ids: string[]) => ({ data: ids.map((id) => ({ price: { id } })) });
  const start = (status: string, items: object, storedId: string | null = "sub_1") => {
    seed("ACTIVE", storedId);
    db.rows("subscription");
    db.seed("plan", { id: "p-free", tier: "FREE", stripePriceId: "price_free" });
    db.seed("plan", { id: "p-pro", tier: "PRO", stripePriceId: "price_pro" });
    void (prisma as any).subscription.update({ where: { id: "s" }, data: { planId: "p-free" } });
    stripe.subs.set("sub_1", { status, created: 1, items });
  };
  const audit = () => db.rows("auditLog").map((r) => [r.action, r.organizationId, r.metadata]);
  const changed = [["billing.plan.change", "a", { planTier: "PRO" }]];

  it.each<[string, string | null, Activation, string[] | undefined]>([
    ["a checkout", "sub_1", "checkout", undefined],
    ["a first subscription", null, "none", undefined],
    ["a price changed in the portal", "sub_1", "none", ["price_minutes", "price_free"]],
  ])("%s: the plan bought is stored, once", async (_what, storedId, activation, pricesBefore) => {
    // Metered prices come first or last; only the plan's own counts.
    start("active", price("price_minutes", "price_pro"), storedId);
    await syncSubscription("a", "sub_1", activation, undefined, pricesBefore);
    await syncSubscription("a", "sub_1", activation, undefined, pricesBefore);
    expect(row().planId).toBe("p-pro");
    expect(audit()).toEqual(changed);
  });

  it("any other event leaves a plan that an operator gave", async () => {
    start("active", price("price_pro"));
    await syncSubscription("a", "sub_1", "active");
    expect(row().planId).toBe("p-free");
    expect(audit()).toEqual([]);
  });

  it.each([
    ["not paid for yet", "incomplete", price("price_pro")],
    ["over", "canceled", price("price_pro")],
    ["with a price of no plan", "active", price("price_other")],
    ["without items", "active", { data: [] }],
    ["with the prices of two plans", "active", price("price_pro", "price_free")],
  ])("a subscription %s: the plan stays", async (_what, status, items) => {
    start(status, items);
    await syncSubscription("a", "sub_1", "checkout");
    expect(row().planId).toBe("p-free");
    expect(audit()).toEqual([]);
    expect(logger.error).toHaveBeenCalledTimes(status === "active" ? 1 : 0);
  });

  it("changed and changed back: a slow first handler doesn't keep the plan in between", async () => {
    start("active", price("price_free"));
    // The first handler has read Pro when the second handles the change back in full.
    stripe.subs.get("sub_1")!.items = price("price_pro");
    stripe.afterRead = async () => {
      stripe.subs.get("sub_1")!.items = price("price_free");
      await syncSubscription("a", "sub_1", "active", undefined, ["price_pro"]);
    };
    await syncSubscription("a", "sub_1", "active", undefined, ["price_free"]);
    expect(row().planId).toBe("p-free");
  });

  it("a new subscription that is paid for between two looks: its plan is stored", async () => {
    start("incomplete", price("price_pro"), null);
    stripe.afterRead = async () => void (stripe.subs.get("sub_1")!.status = "active");
    await syncSubscription("a", "sub_1", "none");
    expect(row()).toMatchObject({ planId: "p-pro", status: "ACTIVE" });
  });

  it("two events of one purchase at once: one audit row", async () => {
    start("active", price("price_pro"));
    stripe.afterRead = () => syncSubscription("a", "sub_1", "active", undefined, []).then(() => undefined);
    await syncSubscription("a", "sub_1", "checkout");
    expect(row().planId).toBe("p-pro");
    expect(audit()).toEqual(changed);
  });

  it("another handler stores the plan after it was read: one audit row", async () => {
    start("active", price("price_pro"));
    db.after("subscription", "findUnique", () => {
      void (prisma as any).subscription.update({ where: { id: "s" }, data: { planId: "p-pro" } });
    });
    await syncSubscription("a", "sub_1", "checkout");
    expect(row().planId).toBe("p-pro");
    expect(audit()).toEqual([]); // the other handler's
  });

  it("the audit row can't be written: the plan stays, and the event fails", async () => {
    start("active", price("price_pro"));
    db.failOnce("auditLog", "create");
    await expect(syncSubscription("a", "sub_1", "checkout")).rejects.toThrow();
    expect(row().planId).toBe("p-free");
  });
});

describe("syncSubscription: two subscriptions", () => {
  it.each([
    ["live", "dead", "sub_new"],
    ["dead", "live", "sub_old"],
    ["dead", "dead", "sub_old"],
    ["live", "live", "sub_new"],
  ])("new %s, old %s: keeps %s", async (newer, older, kept) => {
    seed("ACTIVE", "sub_old");
    stripe.subs.set("sub_old", { status: older === "live" ? "active" : "canceled", created: 1 });
    stripe.subs.set("sub_new", { status: newer === "live" ? "active" : "canceled", created: 2 });

    const result = await syncSubscription("a", "sub_new", "none");

    expect(result.kept).toBe(kept === "sub_new");
    expect(row().stripeSubscriptionId).toBe(kept);
    const warned = db.rows("auditLog").filter((r) => r.action === "billing.two_live_subscriptions");
    expect(warned).toHaveLength(newer === "live" && older === "live" ? 1 : 0);
  });

  it("an event of the older live one changes nothing", async () => {
    seed("ACTIVE", "sub_new");
    stripe.subs.set("sub_old", { status: "past_due", created: 1 });
    stripe.subs.set("sub_new", { status: "active", created: 2 });

    expect((await syncSubscription("a", "sub_old", "none")).kept).toBe(false);
    expect(row()).toMatchObject({ status: "ACTIVE", stripeSubscriptionId: "sub_new" });
    expect(org()).toBe("ACTIVE");
  });
});

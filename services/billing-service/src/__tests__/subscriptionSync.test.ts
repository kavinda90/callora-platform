/** CAL-026 — what Stripe says now decides, and what a sync may do to an organisation. */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { prisma } from "@callora/shared";
import { syncSubscription, type Activation } from "../lib/subscriptionSync.js";

const stripe = vi.hoisted(() => ({
  subs: new Map<string, { status: string; created: number }>(),
}));
vi.mock("@callora/shared", async () => ({
  prisma: (
    await vi.importActual<{ fakeOrgDb: () => unknown }>("../../../../tests/_helpers/fake-org-db")
  ).fakeOrgDb(),
}));
vi.mock("../services/stripe.js", () => ({
  clearMeterItemCacheForOrg: vi.fn(),
  listOpenSubscriptions: async () => [],
  retrieveSubscription: async (id: string) => {
    const sub = stripe.subs.get(id);
    if (!sub) throw Object.assign(new Error("missing"), { code: "resource_missing" });
    return { id, current_period_end: 1_900_000_000, ...sub };
  },
}));

const db = prisma as unknown as {
  reset(): void;
  seed(model: string, row: object): void;
  rows(model: string): Array<Record<string, unknown>>;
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

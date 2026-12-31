import { describe, it, expect, vi, beforeEach } from "vitest";

type CapRow = {
  organizationId: string;
  dailyCapCents: number;
  monthlyCapCents: number;
  currentDayCents: number;
  currentMonthCents: number;
  lastDayResetAt: Date;
  lastMonthResetAt: Date;
};

const mocks = vi.hoisted(() => {
  const store = new Map<string, any>();
  /** Rows locked by a transaction that is still running. */
  const locks = new Map<string, Promise<void>>();
  /** Organisations that aren't here are ordinary customers. */
  const orgs = new Map<string, any>();
  const calls = new Map<string, number>();
  const organization = {
    findUnique: async ({ where }: any) =>
      orgs.get(where.id) ?? { status: "ACTIVE", subscription: { status: "ACTIVE", stripeSubscriptionId: "sub_1" } },
  };
  const usageRecord = {
    aggregate: async ({ where }: any) => ({ _sum: { callsMade: calls.get(where.organizationId) ?? null, leadsScraped: null } }),
  };
  function txClient(done: Promise<void>) {
    return {
      organization,
      usageRecord,
      $queryRaw: async (sql: TemplateStringsArray, orgId: string) => {
        const text = sql.join("?");
        if (text.includes("lock_timeout")) return [];
        if (!/FROM "SpendCap" WHERE "organizationId" = \? FOR UPDATE/.test(text)) throw new Error("no lock");
        const before = locks.get(orgId);
        locks.set(orgId, done);
        await before;
        return [];
      },
      spendCap: {
        findUniqueOrThrow: async ({ where }: any) => ({ ...store.get(where.organizationId) }),
        findUnique: async ({ where }: any) =>
          store.has(where.organizationId) ? { ...store.get(where.organizationId) } : null,
        createMany: async ({ data, skipDuplicates }: any) => {
          if (store.has(data.organizationId) && !skipDuplicates) throw new Error("P2002");
          if (!store.has(data.organizationId)) store.set(data.organizationId, { ...data });
        },
        update: async ({ where, data }: any) => {
          const existing = store.get(where.organizationId);
          if (!existing) throw new Error("not found");
          const next = { ...existing, ...data };
          store.set(where.organizationId, next);
          return next;
        },
      },
    };
  }
  // As in Postgres: transactions run at the same time, and only a row lock makes them wait.
  const prisma = {
    $transaction: vi.fn(async (fn: any) => {
      let end = () => {};
      try {
        return await fn(txClient(new Promise<void>((resolve) => (end = resolve))));
      } finally {
        end();
      }
    }),
    organization,
    spendCap: {
      findUnique: async ({ where }: any) =>
        store.get(where.organizationId) ?? null,
    },
  };
  return { prisma, store, orgs, calls };
});

vi.mock("@callora/shared", async () => ({
  ...(await vi.importActual<object>("../../../../shared/src/quota/trial")),
  prisma: mocks.prisma,
}));

import { assertSpendCap, releaseSpendCap, SpendCapExceededError, peekSpendCap } from "../spendCap.js";

beforeEach(() => {
  mocks.store.clear();
  mocks.orgs.clear();
  mocks.calls.clear();
  mocks.prisma.$transaction.mockClear();
  process.env.DAILY_SPEND_CAP_DEFAULT_CENTS = "1000";
  process.env.MONTHLY_SPEND_CAP_DEFAULT_CENTS = "10000";
});

describe("assertSpendCap", () => {
  it("allows charges below daily cap and accumulates", async () => {
    const r1 = await assertSpendCap("org_a", 300);
    expect(r1.dayCents).toBe(300);
    const r2 = await assertSpendCap("org_a", 500);
    expect(r2.dayCents).toBe(800);
  });

  it("blocks at daily cap with SpendCapExceededError", async () => {
    await assertSpendCap("org_b", 900);
    await expect(assertSpendCap("org_b", 200)).rejects.toBeInstanceOf(
      SpendCapExceededError
    );
  });

  it("resets day counter when lastDayResetAt is in the past", async () => {
    const yesterday = new Date(Date.UTC(2020, 0, 1));
    mocks.store.set("org_c", {
      organizationId: "org_c",
      dailyCapCents: 1000,
      monthlyCapCents: 10000,
      currentDayCents: 990,
      currentMonthCents: 990,
      lastDayResetAt: yesterday,
      lastMonthResetAt: yesterday,
    } as CapRow);
    const out = await assertSpendCap("org_c", 200);
    expect(out).toMatchObject({ reserved: true, dayCents: 200, monthCents: 200 });
    expect(mocks.store.get("org_c").lastDayResetAt.getTime()).toBeGreaterThan(yesterday.getTime());
    // The new day and month are stored, so the next check doesn't start at 0 again.
    expect(await assertSpendCap("org_c", 200)).toMatchObject({ dayCents: 400, monthCents: 400 });
  });

  it("blocks at the monthly cap, and counts nothing for a refused check", async () => {
    await assertSpendCap("org_m", 100);
    Object.assign(mocks.store.get("org_m"), { currentMonthCents: 9_950 });
    await expect(assertSpendCap("org_m", 51)).rejects.toMatchObject({ scope: "monthly" });
    expect(mocks.store.get("org_m")).toMatchObject({ currentDayCents: 100, currentMonthCents: 9_950 });
    expect(await assertSpendCap("org_m", 50)).toMatchObject({ monthCents: 10_000 });
  });

  it("counts checks at the same time once each, and stops them at the cap", async () => {
    const calls = await Promise.all([
      assertSpendCap("org_d", 100),
      assertSpendCap("org_d", 100),
      assertSpendCap("org_d", 100),
    ]);
    const finalDay = Math.max(...calls.map((c) => c.dayCents));
    expect(finalDay).toBe(300);
    const more = await Promise.allSettled(Array.from({ length: 10 }, () => assertSpendCap("org_d", 100)));
    expect(more.filter((c) => c.status === "fulfilled")).toHaveLength(7);
    expect(mocks.store.get("org_d").currentDayCents).toBe(1000);
  });

  it("peekSpendCap reports zero for a fresh org without mutating", async () => {
    const out = await peekSpendCap("org_fresh");
    expect(out.currentDayCents).toBe(0);
    expect(out.dailyCapCents).toBe(1000);
  });
});

describe("releaseSpendCap (CAL-188)", () => {
  const totals = (org: string) => [mocks.store.get(org).currentDayCents, mocks.store.get(org).currentMonthCents];

  it("gives back one reservation, also when many come at once", async () => {
    await assertSpendCap("org_r", 100);
    await Promise.all([1, 2, 3].map(() => releaseSpendCap("org_r", 10, new Date())));
    expect(totals("org_r")).toEqual([70, 70]);
  });

  it("never goes below zero, and leaves other organisations alone", async () => {
    await assertSpendCap("org_r", 5);
    await assertSpendCap("org_s", 5);
    await releaseSpendCap("org_r", 10, new Date());
    expect(totals("org_r")).toEqual([0, 0]);
    expect(totals("org_s")).toEqual([5, 5]);
  });

  it("a reservation of yesterday or last month isn't taken off a newer total", async () => {
    await assertSpendCap("org_r", 50);
    const row = mocks.store.get("org_r");
    const month = new Date(row.lastMonthResetAt);
    row.lastDayResetAt = new Date(month.getTime() + 9 * 86_400_000);
    await releaseSpendCap("org_r", 10, new Date(month.getTime() + 8 * 86_400_000));
    expect(totals("org_r")).toEqual([50, 40]);
    await releaseSpendCap("org_r", 10, new Date(month.getTime() - 1));
    expect(totals("org_r")).toEqual([50, 40]);
  });

  it("does nothing without a row, and refuses a wrong amount", async () => {
    await releaseSpendCap("org_none", 10, new Date());
    expect(mocks.store.has("org_none")).toBe(false);
    for (const cents of [0, -5, 1.5, NaN]) await expect(releaseSpendCap("org_r", cents, new Date())).rejects.toThrow();
  });
});

describe("a free trial (CAL-076)", () => {
  const OURS = { status: "TRIALING", stripeSubscriptionId: null };
  const trial = (id: string, status = "TRIAL", subscription: object = OURS) => mocks.orgs.set(id, { status, subscription });
  const month = (id: string) => mocks.store.get(id).currentMonthCents;
  /** As if everything so far had happened in January 2020. */
  const longAgo = (id: string) =>
    Object.assign(mocks.store.get(id), { lastDayResetAt: new Date(Date.UTC(2020, 0, 31)), lastMonthResetAt: new Date(Date.UTC(2020, 0, 1)) });

  it("has $1.50 for searches, AI and emails: 150 cents pass, 151 don't", async () => {
    trial("t");
    await expect(assertSpendCap("t", 151)).rejects.toMatchObject({ scope: "trial", capCents: 150 });
    await assertSpendCap("t", 150);
    await expect(assertSpendCap("t", 1)).rejects.toBeInstanceOf(SpendCapExceededError);
    expect(month("t")).toBe(150);
  });

  it("two checks at once that would each fit alone: one is refused", async () => {
    trial("t");
    const both = await Promise.allSettled([assertSpendCap("t", 100), assertSpendCap("t", 100)]);
    expect(both.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(month("t")).toBe(100);
  });

  it.each([
    ["running", "TRIAL"],
    ["paused", "PAST_DUE"],
    ["suspended", "SUSPENDED"],
  ])("%s: a new month gives nothing back", async (_name, status) => {
    trial("t");
    await assertSpendCap("t", 140);
    longAgo("t");
    trial("t", status);
    await expect(assertSpendCap("t", 11)).rejects.toMatchObject({ scope: "trial" });
    expect(await assertSpendCap("t", 10)).toMatchObject({ monthCents: 150, dayCents: 10 });
    expect(await peekSpendCap("t")).toMatchObject({ trial: true, currentMonthCents: 150 });
  });

  it("a release is taken off in every month", async () => {
    trial("t");
    await assertSpendCap("t", 100);
    longAgo("t");
    await assertSpendCap("t", 10);
    await releaseSpendCap("t", 10, new Date());
    expect(month("t")).toBe(100);
  });

  it("calls are limited by their number and take nothing from the $1.50", async () => {
    trial("t");
    await assertSpendCap("t", 150);
    mocks.calls.set("t", 24);
    mocks.calls.set("other", 99);
    // Nothing taken, so nothing to give back (CAL-307).
    expect(await assertSpendCap("t", 50, "call")).toMatchObject({ reserved: false });
    expect(month("t")).toBe(150);
    mocks.calls.set("t", 25);
    await expect(assertSpendCap("t", 50, "call")).rejects.toMatchObject({ scope: "trial", capCents: 25 });
  });

  it.each(["dailyCapCents", "monthlyCapCents"])("an operator's %s of 0 stops the calls", async (field) => {
    trial("t");
    await assertSpendCap("t", 1);
    Object.assign(mocks.store.get("t"), { [field]: 0 });
    await expect(assertSpendCap("t", 50, "call")).rejects.toMatchObject({ capCents: 0 });
  });

  it.each(["call-trigger", "lead-scrape", "campaign-run"])("%s takes nothing from a trial", async (action) => {
    trial("t");
    await assertSpendCap("t", 100, action);
    expect(month("t")).toBe(0);
  });

  it("an unknown action is counted", async () => {
    trial("t");
    await assertSpendCap("t", 100, "something-new");
    expect(month("t")).toBe(100);
  });

  it.each([
    ["a customer", "ACTIVE", { status: "ACTIVE", stripeSubscriptionId: "sub_1" }],
    ["one who owes money", "PAST_DUE", { status: "PAST_DUE", stripeSubscriptionId: "sub_1" }],
    ["a trial at Stripe", "ACTIVE", { status: "TRIALING", stripeSubscriptionId: "sub_1" }],
    ["free access from an operator", "ACTIVE", OURS],
  ])("%s: every action counts as before, and the month resets", async (_name, status, sub) => {
    trial("c", status, sub);
    mocks.calls.set("c", 500);
    for (const action of [undefined, "call", "call-trigger", "lead-scrape", "campaign-run"]) await assertSpendCap("c", 100, action);
    expect(month("c")).toBe(500);
    longAgo("c");
    expect(await assertSpendCap("c", 100, "call")).toMatchObject({ monthCents: 100 });
    expect(await peekSpendCap("c")).toMatchObject({ trial: false, currentMonthCents: 100 });
  });

  it("paying gives the ordinary caps at once; an operator's lower cap counts, a higher one doesn't", async () => {
    trial("t");
    await assertSpendCap("t", 150);
    mocks.orgs.delete("t");
    expect(await assertSpendCap("t", 500)).toMatchObject({ monthCents: 650 });

    trial("low");
    await assertSpendCap("low", 1);
    mocks.store.get("low").monthlyCapCents = 50;
    await expect(assertSpendCap("low", 50)).rejects.toMatchObject({ capCents: 50 });
    mocks.store.get("low").monthlyCapCents = 99_999;
    await expect(assertSpendCap("low", 150)).rejects.toMatchObject({ capCents: 150 });
  });
});

describe("the standard limits follow the plan (CAL-315, D-038)", () => {
  const plan = (org: string, tier: string) =>
    mocks.orgs.set(org, { status: "ACTIVE", subscription: { status: "ACTIVE", stripeSubscriptionId: "sub_1", plan: { tier } } });

  it("without a setting: $150 and $1,500 for Pro, $100 and $1,000 for the others", async () => {
    delete process.env.DAILY_SPEND_CAP_DEFAULT_CENTS;
    delete process.env.MONTHLY_SPEND_CAP_DEFAULT_CENTS;
    for (const [tier, daily, monthly] of [["FREE", 10_000, 100_000], ["STARTER", 10_000, 100_000], ["PRO", 15_000, 150_000], ["ENTERPRISE", 10_000, 100_000]] as const) {
      plan(tier, tier);
      expect(await peekSpendCap(tier)).toMatchObject({ dailyCapCents: daily, monthlyCapCents: monthly });
      expect(await assertSpendCap(tier, daily)).toMatchObject({ dayCents: daily });
      await expect(assertSpendCap(tier, 1)).rejects.toMatchObject({ scope: "daily", capCents: daily });
      Object.assign(mocks.store.get(tier), { currentDayCents: 0, currentMonthCents: monthly });
      await expect(assertSpendCap(tier, 1)).rejects.toMatchObject({ scope: "monthly", capCents: monthly });
    }
  });

  it("a change of plan counts at once, in both directions", async () => {
    plan("a", "STARTER");
    await assertSpendCap("a", 1000);
    await expect(assertSpendCap("a", 1)).rejects.toMatchObject({ capCents: 1000 });
    plan("a", "PRO");
    expect(await assertSpendCap("a", 500)).toMatchObject({ dayCents: 1500 });
    plan("a", "STARTER");
    await expect(assertSpendCap("a", 1)).rejects.toMatchObject({ capCents: 1000 });
    expect(await peekSpendCap("a")).toMatchObject({ dailyCapCents: 1000 });
  });

  it("an operator's own limit stays, whatever the plan, also 0", async () => {
    plan("a", "PRO");
    await assertSpendCap("a", 1);
    Object.assign(mocks.store.get("a"), { dailyCapCents: 200, monthlyCapCents: 5000 });
    await expect(assertSpendCap("a", 200)).rejects.toMatchObject({ scope: "daily", capCents: 200 });
    mocks.store.get("a").dailyCapCents = 0;
    await expect(assertSpendCap("a", 1)).rejects.toMatchObject({ capCents: 0 });
    // Only one of the two set: the other one is still the plan's.
    Object.assign(mocks.store.get("a"), { dailyCapCents: -1, monthlyCapCents: 700 });
    expect(await peekSpendCap("a")).toMatchObject({ dailyCapCents: 1500, monthlyCapCents: 700 });
  });
});

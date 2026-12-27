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
  function txClient(done: Promise<void>) {
    return {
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
    spendCap: {
      findUnique: async ({ where }: any) =>
        store.get(where.organizationId) ?? null,
    },
  };
  return { prisma, store };
});

vi.mock("@callora/shared", () => ({ prisma: mocks.prisma }));

import { assertSpendCap, releaseSpendCap, SpendCapExceededError, peekSpendCap } from "../spendCap.js";

beforeEach(() => {
  mocks.store.clear();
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
    expect(out).toMatchObject({ dayCents: 200, monthCents: 200 });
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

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
        if (!sql.join("?").includes("FOR UPDATE")) throw new Error("no lock");
        const before = locks.get(orgId);
        locks.set(orgId, done);
        await before;
        return [];
      },
      spendCap: {
        findUniqueOrThrow: async ({ where }: any) => ({ ...store.get(where.organizationId) }),
        createMany: async ({ data }: any) => {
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

import { assertSpendCap, SpendCapExceededError, peekSpendCap } from "../spendCap.js";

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
    expect(out.dayCents).toBe(200);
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

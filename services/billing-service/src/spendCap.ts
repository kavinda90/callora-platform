import { onTrialMoney, prisma, TRIAL_LIMITS, trialUsage } from "@callora/shared";

/**
 * Thrown when a spend-cap check would be violated. Other services should map
 * this to a 402 / 429 response.
 */
export class SpendCapExceededError extends Error {
  readonly orgId: string;
  readonly scope: "daily" | "monthly" | "trial";
  readonly capCents: number;
  readonly currentCents: number;
  readonly attemptedCents: number;

  constructor(
    orgId: string,
    scope: "daily" | "monthly" | "trial",
    capCents: number,
    currentCents: number,
    attemptedCents: number
  ) {
    super(
      `Spend cap exceeded for org ${orgId} (${scope}): cap=${capCents} current=${currentCents} attempted=${attemptedCents}`
    );
    this.name = "SpendCapExceededError";
    this.orgId = orgId;
    this.scope = scope;
    this.capCents = capCents;
    this.currentCents = currentCents;
    this.attemptedCents = attemptedCents;
  }
}

/** Stored when no operator chose a limit: the plan's standard one applies, also after a change of plan. */
const STANDARD = -1;

type StoredCaps = { dailyCapCents: number; monthlyCapCents: number };

/**
 * The limits that apply. Pro has 1.5 times the standard ones, $150 a day and $1,500 a
 * month, because its 2,000 calls alone take $1,000 (D-038).
 */
function capsOf(stored: StoredCaps | null, tier: string | undefined): StoredCaps {
  const times = tier === "PRO" ? 1.5 : 1;
  const daily = Number(process.env.DAILY_SPEND_CAP_DEFAULT_CENTS) || 10_000; // $100
  const monthly = Number(process.env.MONTHLY_SPEND_CAP_DEFAULT_CENTS) || 100_000; // $1000
  const own = (cents: number | undefined, standard: number) =>
    cents === undefined || cents < 0 ? Math.floor(standard * times) : cents;
  return { dailyCapCents: own(stored?.dailyCapCents, daily), monthlyCapCents: own(stored?.monthlyCapCents, monthly) };
}

function startOfUtcDay(d: Date): Date {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
}

function startOfUtcMonth(d: Date): Date {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1));
}

/** A trial's money is for its whole life, and far less than the stored limit. */
const capOfMonth = (storedCents: number, trial: boolean) =>
  trial ? Math.min(storedCents, TRIAL_LIMITS.otherCents) : storedCents;

/** During a trial these are limited by the number of calls, leads or runs, not by money. */
const NO_TRIAL_MONEY = new Set(["call-trigger", "lead-scrape", "campaign-run"]);

const PLAN_STATE = {
  select: {
    status: true,
    subscription: { select: { status: true, stripeSubscriptionId: true, plan: { select: { tier: true } } } },
  },
} as const;

/**
 * Atomically check + reserve `costCents` against the org's spend cap.
 * Throws SpendCapExceededError on violation. Checks for one org wait for each
 * other on its row.
 *
 * A trial's month never ends: `otherCents` is for its whole life, and what `action`
 * names takes nothing from it (CAL-076). For everyone else `action` means nothing.
 */
export async function assertSpendCap(
  orgId: string,
  costCents: number,
  action?: string
): Promise<{ ok: true; reserved: boolean; dayCents: number; monthCents: number }> {
  if (!Number.isFinite(costCents) || costCents < 0) {
    throw new Error(`assertSpendCap: invalid costCents=${costCents}`);
  }

  const now = new Date();
  const dayStart = startOfUtcDay(now);
  const monthStart = startOfUtcMonth(now);

  return prisma.$transaction(async (tx: any) => {
    // A check that can't get the row soon fails, so that it doesn't hold a connection.
    await tx.$queryRaw`SELECT set_config('lock_timeout', '2s', true)`;
    await tx.spendCap.createMany({
      data: {
        organizationId: orgId,
        dailyCapCents: STANDARD,
        monthlyCapCents: STANDARD,
        currentDayCents: 0,
        currentMonthCents: 0,
        lastDayResetAt: dayStart,
        lastMonthResetAt: monthStart,
      },
      skipDuplicates: true,
    });
    // Without the lock, two checks at once both read the old total and one is lost.
    await tx.$queryRaw`SELECT "id" FROM "SpendCap" WHERE "organizationId" = ${orgId} FOR UPDATE`;
    const cap = await tx.spendCap.findUniqueOrThrow({ where: { organizationId: orgId } });

    let dayCents = cap.currentDayCents;
    let monthCents = cap.currentMonthCents;
    let lastDayResetAt = cap.lastDayResetAt;
    let lastMonthResetAt = cap.lastMonthResetAt;

    if (lastDayResetAt < dayStart) {
      dayCents = 0;
      lastDayResetAt = dayStart;
    }
    const org = await tx.organization.findUnique({ where: { id: orgId }, ...PLAN_STATE });
    const trial = !!org && onTrialMoney(org, org.subscription);
    const { dailyCapCents, monthlyCapCents } = capsOf(cap, org?.subscription?.plan?.tier);
    if (trial && action === "call") {
      // An operator's cap of 0 stops the calls too.
      if (!dailyCapCents) throw new SpendCapExceededError(orgId, "daily", 0, dayCents, costCents);
      if (!monthlyCapCents) throw new SpendCapExceededError(orgId, "monthly", 0, monthCents, costCents);
      const { calls } = await trialUsage(tx, orgId);
      if (calls >= TRIAL_LIMITS.calls) {
        throw new SpendCapExceededError(orgId, "trial", TRIAL_LIMITS.calls, calls, 1);
      }
    }
    if (trial && action && (action === "call" || NO_TRIAL_MONEY.has(action))) {
      return { ok: true as const, reserved: false, dayCents, monthCents };
    }
    const monthlyCap = capOfMonth(monthlyCapCents, trial);

    // Not for a trial. `releaseSpendCap` relies on the old date to find its month.
    if (!trial && lastMonthResetAt < monthStart) {
      monthCents = 0;
      lastMonthResetAt = monthStart;
    }

    const projectedDay = dayCents + costCents;
    const projectedMonth = monthCents + costCents;

    if (projectedDay > dailyCapCents) {
      throw new SpendCapExceededError(
        orgId,
        "daily",
        dailyCapCents,
        dayCents,
        costCents
      );
    }
    if (projectedMonth > monthlyCap) {
      throw new SpendCapExceededError(
        orgId,
        trial ? "trial" : "monthly",
        monthlyCap,
        monthCents,
        costCents
      );
    }

    await tx.spendCap.update({
      where: { organizationId: orgId },
      data: {
        currentDayCents: projectedDay,
        currentMonthCents: projectedMonth,
        lastDayResetAt,
        lastMonthResetAt,
      },
    });

    return { ok: true as const, reserved: true, dayCents: projectedDay, monthCents: projectedMonth };
  });
}

/**
 * Give back a reservation for something that certainly didn't happen (CAL-188).
 * Only from the day and month it was counted in, and never below zero.
 */
export async function releaseSpendCap(orgId: string, costCents: number, reservedAt: Date): Promise<void> {
  if (!Number.isInteger(costCents) || costCents <= 0) {
    throw new Error(`releaseSpendCap: invalid costCents=${costCents}`);
  }
  await prisma.$transaction(async (tx: any) => {
    await tx.$queryRaw`SELECT set_config('lock_timeout', '2s', true)`;
    await tx.$queryRaw`SELECT "id" FROM "SpendCap" WHERE "organizationId" = ${orgId} FOR UPDATE`;
    const cap = await tx.spendCap.findUnique({ where: { organizationId: orgId } });
    if (!cap) return;
    // Counted before a reset: that total is gone already.
    const sameDay = startOfUtcDay(reservedAt) >= startOfUtcDay(cap.lastDayResetAt);
    const sameMonth = startOfUtcMonth(reservedAt) >= startOfUtcMonth(cap.lastMonthResetAt);
    await tx.spendCap.update({
      where: { organizationId: orgId },
      data: {
        currentDayCents: sameDay ? Math.max(0, cap.currentDayCents - costCents) : cap.currentDayCents,
        currentMonthCents: sameMonth ? Math.max(0, cap.currentMonthCents - costCents) : cap.currentMonthCents,
      },
    });
  });
}

/**
 * Read-only peek at the current cap state (with virtual reset applied).
 * Does NOT mutate counters.
 */
export async function peekSpendCap(orgId: string) {
  const org = await prisma.organization.findUnique({ where: { id: orgId }, ...PLAN_STATE });
  const trial = !!org && onTrialMoney(org, org.subscription);
  const cap = await prisma.spendCap.findUnique({ where: { organizationId: orgId } });
  const { dailyCapCents, monthlyCapCents } = capsOf(cap, org?.subscription?.plan?.tier);
  if (!cap) {
    return {
      organizationId: orgId,
      dailyCapCents,
      monthlyCapCents: capOfMonth(monthlyCapCents, trial),
      currentDayCents: 0,
      currentMonthCents: 0,
      trial,
    };
  }
  const now = new Date();
  const dayStart = startOfUtcDay(now);
  const monthStart = startOfUtcMonth(now);
  return {
    organizationId: orgId,
    dailyCapCents,
    monthlyCapCents: capOfMonth(monthlyCapCents, trial),
    currentDayCents: cap.lastDayResetAt < dayStart ? 0 : cap.currentDayCents,
    currentMonthCents:
      !trial && cap.lastMonthResetAt < monthStart ? 0 : cap.currentMonthCents,
    trial,
  };
}

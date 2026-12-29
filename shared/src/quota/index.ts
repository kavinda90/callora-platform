import type { OrgStatus, Prisma } from "../prisma/generated/index.js";
import prisma from "../prisma/index.js";
import { TRIAL_LIMITS, onTrialMoney, trialUsage } from "./trial.js";

export * from "./trial.js";

/**
 * True once an admin has confirmed deletion of the organisation (`gdprDeletedAt`
 * is set), or if there is no such organisation. Nothing may then call, email,
 * buy or charge for it. Throws if the lookup fails, so callers stop. (CAL-070)
 */
export async function isOrgClosed(organizationId: string): Promise<boolean> {
  const org = await prisma.organization.findUnique({
    where: { id: organizationId },
    select: { gdprDeletedAt: true },
  });
  return !org || org.gdprDeletedAt !== null;
}

/** The statuses the API answers with 402. A new status doesn't compile until it is listed. */
const BLOCKED: Record<OrgStatus, boolean> = {
  TRIAL: false,
  ACTIVE: false,
  PAUSED_NO_CREDIT: false,
  PAST_DUE: true,
  SUSPENDED: true,
  CANCELED: true,
};

export const ORG_STATE = { select: { status: true, gdprDeletedAt: true } } as const;

type OrgState = { status: OrgStatus; gdprDeletedAt: Date | null };

/** `isOrgBlocked` for a row read with `ORG_STATE`, for example under a lock. */
export const isBlocked = (org: OrgState): boolean => Boolean(org.gdprDeletedAt) || BLOCKED[org.status];

/**
 * True for an organisation that is overdue, suspended, cancelled, deleted or
 * unknown. Check it before starting anything that contacts a prospect, buys or
 * costs money and isn't charged first with `meterAndCharge`. Throws if the
 * lookup fails, so callers stop. (CAL-124)
 *
 * Don't use it for payments, opt-outs, incoming replies or the results of a call
 * that took place: those go on while blocked. `isOrgClosed` is the check there.
 */
export async function isOrgBlocked(organizationId: string): Promise<boolean> {
  return (await findBlockedOrgs([organizationId])).has(organizationId);
}

/** `isOrgBlocked` for several organisations in one query. */
export async function findBlockedOrgs(organizationIds: string[]): Promise<Set<string>> {
  if (organizationIds.length === 0) return new Set();
  const orgs = await prisma.organization.findMany({
    where: { id: { in: organizationIds } },
    select: { id: true, ...ORG_STATE.select },
  });
  const allowed = new Set(orgs.filter((org) => !isBlocked(org)).map((org) => org.id));
  return new Set(organizationIds.filter((id) => !allowed.has(id)));
}

// =====================================================================
// Legacy quota helpers (kept for back-compat with the monolith routes
// that already call assertWithinQuota / recordUsage). New code should
// use `meterAndCharge` instead.
// =====================================================================

export type UsageKind = "call" | "lead" | "aiToken";

function currentPeriod(now = new Date()) {
  const start = new Date(now.getFullYear(), now.getMonth(), 1);
  const end = new Date(now.getFullYear(), now.getMonth() + 1, 1);
  return { start, end };
}

async function getOrCreateUsage(organizationId: string) {
  const { start, end } = currentPeriod();
  const where = { organizationId_periodStart: { organizationId, periodStart: start } };
  const existing = await prisma.usageRecord.findUnique({ where });
  if (existing) return existing;
  // Not an upsert: two first uses of a month at once would fail each other.
  await prisma.usageRecord.createMany({
    data: [{ organizationId, periodStart: start, periodEnd: end }],
    skipDuplicates: true,
  });
  const created = await prisma.usageRecord.findUnique({ where });
  if (!created) throw new Error("usage record not created");
  return created;
}

/** `leadsLeft`: what a trial may still add in its whole life; null for everyone else. */
export async function assertWithinQuota(
  organizationId: string,
  kind: UsageKind,
  amount = 1
): Promise<{ leadsLeft: number | null }> {
  const sub = await prisma.subscription.findUnique({
    where: { organizationId },
    include: { plan: true, organization: ORG_STATE },
  });
  if (!sub) throw new QuotaError("No subscription", 402);
  if (sub.organization?.gdprDeletedAt) throw new QuotaError("Organization is closed", 402, true);
  if (sub.organization && isBlocked(sub.organization)) {
    throw new QuotaError("Organization is blocked", 402, true);
  }

  let leadsLeft: number | null = null;
  if (sub.organization && onTrialMoney(sub.organization, sub)) {
    const used = await trialUsage(prisma, organizationId);
    if (kind === "call" && used.calls + amount > TRIAL_LIMITS.calls) {
      throw new QuotaError("The trial's calls are used up", 429, false, true);
    }
    if (kind === "lead" && used.leads + amount > TRIAL_LIMITS.leads) {
      throw new QuotaError("The trial's leads are used up", 429, false, true);
    }
    leadsLeft = Math.max(0, TRIAL_LIMITS.leads - used.leads);
  }

  const usage = await getOrCreateUsage(organizationId);

  if (kind === "call" && usage.callsMade + amount > sub.plan.monthlyCallQuota) {
    throw new QuotaError("Monthly call quota exceeded", 429);
  }
  if (kind === "lead" && usage.leadsScraped + amount > sub.plan.monthlyLeadQuota) {
    throw new QuotaError("Monthly lead quota exceeded", 429);
  }
  return { leadsLeft };
}

/**
 * Counts one lead of a trial before it is stored, or says that all are used up.
 * Searches at the same moment wait for each other here. (CAL-076)
 */
export async function takeTrialLead(organizationId: string): Promise<boolean> {
  const { id } = await getOrCreateUsage(organizationId);
  return prisma.$transaction(async (tx) => {
    // So that the sum below stays true. Always in this order, or two searches block each other.
    await tx.$queryRaw`SELECT 1 FROM "UsageRecord" WHERE "organizationId" = ${organizationId} ORDER BY "id" FOR UPDATE`;
    const { leads } = await trialUsage(tx, organizationId);
    if (leads >= TRIAL_LIMITS.leads) return false;
    await tx.usageRecord.update({ where: { id }, data: { leadsScraped: { increment: 1 } } });
    return true;
  });
}

export async function recordUsage(
  organizationId: string,
  // Not in UsageKind: assertWithinQuota has no check for places.
  kind: UsageKind | "place",
  amount = 1
) {
  const { start } = currentPeriod();
  const field =
    kind === "place"
      ? "placesScraped"
      : kind === "call" ? "callsMade" : kind === "lead" ? "leadsScraped" : "aiTokens";
  await getOrCreateUsage(organizationId);
  await prisma.usageRecord.update({
    where: { organizationId_periodStart: { organizationId, periodStart: start } },
    data: { [field]: { increment: amount } },
  });
}

export class QuotaError extends Error {
  status: number;
  /** Refused because of the organisation's status, not because of a limit. */
  readonly blocked: boolean;
  /** A trial has used up what it gets in its whole life: a new month doesn't help. */
  readonly trial: boolean;
  constructor(message: string, status = 429, blocked = false, trial = false) {
    super(message);
    this.trial = trial;
    this.name = "QuotaError";
    this.status = status;
    this.blocked = blocked;
  }
}

// =====================================================================
// New per-kind quota enforcement (Phase 1, Agent 2).
//
// `meterAndCharge` atomically checks the org's plan limit for a single
// resource kind and increments the matching UsageRecord counter inside a
// $transaction so two concurrent requests cannot both pass a limit.
//
// Counter / limit mapping:
//   VAPI_CALL    → UsageRecord.callsMade      Plan.maxCallsPerMonth (falls back to monthlyCallQuota)
//   PLACES       → UsageRecord.placesScraped  Plan.maxPlacesPerMonth (20 for each search)
//   GEMINI_TOKEN → UsageRecord.aiTokens       Plan.maxGeminiTokensPerMonth
//   EMAIL        → UsageRecord.emailsSent     Plan.maxEmailsPerMonth
//
// A null limit means "unlimited" — the helper still increments the counter
// so the platform can see usage, but never throws.
// =====================================================================

export type MeterKind =
  | "PLACES"
  | "GEMINI_TOKEN"
  | "VAPI_CALL"
  | "EMAIL"
  | "API_CALL"
  // Phase 5 Agent M5 — per-period Vapi spend in cents (post-markup). No plan
  // limit; this counter exists for reporting only.
  | "VAPI_SPEND_CENTS";

export class QuotaExceededError extends Error {
  readonly kind: MeterKind;
  readonly current: number;
  readonly limit: number;
  readonly units: number;
  readonly status = 429 as const;
  /** Refused because of the organisation's status, not because of a limit. */
  readonly blocked: boolean;

  constructor(kind: MeterKind, current: number, limit: number, units: number, blocked = false) {
    super(
      blocked
        ? `Organization is blocked: ${kind} refused`
        : `Monthly quota exceeded for ${kind}: ${current} + ${units} > ${limit}`
    );
    this.blocked = blocked;
    this.name = "QuotaExceededError";
    this.kind = kind;
    this.current = current;
    this.limit = limit;
    this.units = units;
  }
}

export class SeatLimitExceededError extends Error {
  readonly current: number;
  readonly limit: number;
  readonly status = 402 as const;

  constructor(current: number, limit: number) {
    super(`Seat limit reached: ${current}/${limit}`);
    this.name = "SeatLimitExceededError";
    this.current = current;
    this.limit = limit;
  }
}

interface KindMapping {
  field:
    | "callsMade"
    | "placesScraped"
    | "aiTokens"
    | "emailsSent"
    | "apiCallsThisMonth"
    | "vapiSpendCents";
  resolveLimit: (plan: {
    monthlyCallQuota: number;
    maxCallsPerMonth: number | null;
    maxPlacesPerMonth: number | null;
    maxGeminiTokensPerMonth: number | null;
    maxEmailsPerMonth: number | null;
    maxApiCallsPerMonth?: number | null;
  }) => number | null;
}

const KIND_MAP: Record<MeterKind, KindMapping> = {
  VAPI_CALL: {
    field: "callsMade",
    // Prefer the new column when set, otherwise fall back to the legacy
    // monthlyCallQuota so existing seeded plans keep working.
    resolveLimit: (p) =>
      p.maxCallsPerMonth ?? p.monthlyCallQuota ?? null,
  },
  PLACES: {
    field: "placesScraped",
    resolveLimit: (p) => p.maxPlacesPerMonth,
  },
  GEMINI_TOKEN: {
    field: "aiTokens",
    resolveLimit: (p) => p.maxGeminiTokensPerMonth,
  },
  EMAIL: {
    field: "emailsSent",
    resolveLimit: (p) => p.maxEmailsPerMonth,
  },
  API_CALL: {
    field: "apiCallsThisMonth",
    resolveLimit: (p) => p.maxApiCallsPerMonth ?? null,
  },
  // Phase 5 Agent M5 — uncapped Vapi spend reporting counter.
  VAPI_SPEND_CENTS: {
    field: "vapiSpendCents",
    resolveLimit: () => null,
  },
};

/**
 * Throws SeatLimitExceededError if adding one more user to `organizationId`
 * would exceed the org's plan seat limit. A null/undefined seatLimit on
 * the Plan means unlimited.
 *
 * Safe to call from inside a transaction by passing the tx client as the
 * second arg — falls back to the global prisma client otherwise.
 *
 * `reserved`: places that are already promised, by open invitations (CAL-259).
 */
export async function assertSeatAvailable(
  organizationId: string,
  client: typeof prisma | any = prisma,
  reserved = 0
): Promise<void> {
  const sub = await client.subscription.findUnique({
    where: { organizationId },
    include: { plan: true },
  });
  // If there's no plan yet (e.g. in the same tx that creates it), skip —
  // the route is responsible for passing the plan in directly via the
  // `assertSeatAvailableForPlan` variant below.
  if (!sub) return;
  const limit = sub.plan.seatLimit;
  if (limit == null) return;
  const current = (await client.user.count({ where: { organizationId } })) + reserved;
  if (current + 1 > limit) {
    throw new SeatLimitExceededError(current, limit);
  }
}

/**
 * Variant for callers that already have a `seatLimit` in hand (e.g. the
 * registration flow looks up the FREE plan up-front, before the
 * Subscription row exists). Pass the seat limit directly.
 */
export async function assertSeatAvailableForLimit(
  organizationId: string,
  seatLimit: number | null | undefined,
  client: typeof prisma | any = prisma
): Promise<void> {
  if (seatLimit == null) return;
  const current = await client.user.count({ where: { organizationId } });
  if (current + 1 > seatLimit) {
    throw new SeatLimitExceededError(current, seatLimit);
  }
}

/**
 * Whether a kind is charged before the work or after the vendor has answered.
 * Usage that already happened is recorded for a blocked organisation too.
 */
const CHARGED: Record<MeterKind, "before" | "after"> = {
  VAPI_CALL: "before",
  EMAIL: "before",
  PLACES: "after",
  GEMINI_TOKEN: "after",
  API_CALL: "after",
  VAPI_SPEND_CENTS: "after",
};

/**
 * Takes `units` of one kind inside the caller's transaction, so that what it
 * pays for commits or rolls back with it. Throws `QuotaExceededError` over the
 * plan's limit. The kinds charged before the work are also refused, with
 * `blocked`, for a blocked organisation (CAL-124). The status is checked even
 * when `units` is 0. `evenIfBlocked` is only for our own email to the customer: it
 * is counted, but never refused because of the plan's limit, or a customer who sent
 * many emails could no longer reset a password (CAL-261).
 */
export async function chargeInTx(
  tx: Prisma.TransactionClient,
  organizationId: string,
  kind: MeterKind,
  units: number,
  { evenIfBlocked = false }: { evenIfBlocked?: boolean } = {}
): Promise<void> {
  const sub = await tx.subscription.findUnique({
    where: { organizationId },
    include: { plan: true, organization: ORG_STATE },
  });
  // No subscription = no plan to meter against. Treat as quota error so the
  // caller surfaces a 4xx rather than silently allowing usage.
  if (!sub) throw new QuotaExceededError(kind, 0, 0, units);
  // An organisation being deleted is refused for every kind (CAL-070). Both
  // checks also stop jobs that were already queued.
  const org = sub.organization;
  const refused = org?.gdprDeletedAt || (CHARGED[kind] === "before" && !evenIfBlocked && org && isBlocked(org));
  if (refused) throw new QuotaExceededError(kind, 0, 0, units, true);
  if (units <= 0) return;

  const mapping = KIND_MAP[kind];
  const limit = evenIfBlocked ? null : mapping.resolveLimit(sub.plan);
  const { start, end } = currentPeriod();
  const period = { organizationId_periodStart: { organizationId, periodStart: start } };

  // ON CONFLICT DO NOTHING: two first charges of a month must not fail each other.
  if (!(await tx.usageRecord.findUnique({ where: period }))) {
    await tx.usageRecord.createMany({
      data: [{ organizationId, periodStart: start, periodEnd: end }],
      skipDuplicates: true,
    });
  }

  const data = { [mapping.field]: { increment: units } };
  // No limit set on the plan.
  if (limit == null) {
    await tx.usageRecord.update({ where: period, data });
    return;
  }
  // One UPDATE … WHERE: a read followed by a write lets concurrent calls all pass.
  const { count } = await tx.usageRecord.updateMany({
    where: { organizationId, periodStart: start, [mapping.field]: { lte: limit - units } },
    data,
  });
  if (count === 0) {
    const row = await tx.usageRecord.findUnique({ where: period });
    throw new QuotaExceededError(kind, Number(row?.[mapping.field] ?? 0), limit, units);
  }
}

/** `chargeInTx` in a transaction of its own. */
export async function meterAndCharge(
  organizationId: string,
  kind: MeterKind,
  units: number,
  options: { evenIfBlocked?: boolean } = {}
): Promise<void> {
  if (units <= 0) return;
  await prisma.$transaction((tx) => chargeInTx(tx, organizationId, kind, units, options));
}

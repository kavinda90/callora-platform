/**
 * CAL-012: the plan's limits in shared/src/quota/index.ts, per kind of use. That two
 * requests at once can't both pass is shown on a real database (repeat-calls.check.mjs).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "../shared/src/prisma/index";
import {
  QuotaError, QuotaExceededError, SeatLimitExceededError,
  assertSeatAvailable, assertSeatAvailableForLimit, assertWithinQuota, meterAndCharge, recordUsage, type MeterKind,
} from "../shared/src/quota/index";

vi.mock("../shared/src/prisma/index", async () => ({
  default: (await vi.importActual<any>("./_helpers/fake-org-db")).fakeOrgDb(),
}));

type Row = Record<string, any>;
const db = prisma as unknown as { reset(): void; seed(model: string, ...rows: Row[]): void; rows(model: string): Row[] };

const KINDS: [MeterKind, string, string | null][] = [
  ["VAPI_CALL", "callsMade", "maxCallsPerMonth"],
  ["PLACES", "placesScraped", "maxPlacesPerMonth"],
  ["GEMINI_TOKEN", "aiTokens", "maxGeminiTokensPerMonth"],
  ["EMAIL", "emailsSent", "maxEmailsPerMonth"],
  ["API_CALL", "apiCallsThisMonth", "maxApiCallsPerMonth"],
  ["VAPI_SPEND_CENTS", "vapiSpendCents", null],
];
const LIMITED = KINDS.filter(([, , limit]) => limit);
const COUNTERS = Object.fromEntries(KINDS.map(([, field]) => [field, 0]));

const month = () => new Date(new Date().getFullYear(), new Date().getMonth(), 1);
const nextMonth = () => new Date(new Date().getFullYear(), new Date().getMonth() + 1, 1);
const NO_LIMITS = Object.fromEntries(LIMITED.map(([, , limit]) => [limit, null]));

function customer({ plan = {}, org = {}, id = "a" }: { plan?: Row; org?: Row; id?: string } = {}) {
  db.seed("organization", { id, status: "ACTIVE", gdprDeletedAt: null, ...org });
  db.seed("plan", { id: `plan-${id}`, monthlyCallQuota: 5, monthlyLeadQuota: 7, seatLimit: null, ...NO_LIMITS, ...plan });
  db.seed("subscription", { id: `sub-${id}`, organizationId: id, planId: `plan-${id}`, status: "ACTIVE", stripeSubscriptionId: "sub_x" });
}
const used = (values: Row, id = "a", periodStart = month()) =>
  db.seed("usageRecord", { id: `u-${id}-${periodStart.getTime()}`, organizationId: id, periodStart, periodEnd: nextMonth(), leadsScraped: 0, ...COUNTERS, ...values });
const record = (id = "a") => db.rows("usageRecord").find((r) => r.organizationId === id && r.periodStart.getTime() === month().getTime());

beforeEach(() => db.reset());

describe("meterAndCharge", () => {
  it.each(LIMITED)("%s: counted up to the plan's limit, and refused above it", async (kind, field, limit) => {
    customer({ plan: { [limit!]: 10 } });
    used({ [field]: 6 });
    await meterAndCharge("a", kind, 4);
    expect(record()).toMatchObject({ ...COUNTERS, [field]: 10 });

    const refused = await meterAndCharge("a", kind, 1).catch((err) => err);
    expect(refused).toBeInstanceOf(QuotaExceededError);
    expect(refused).toMatchObject({ status: 429, kind, current: 10, limit: 10, units: 1, blocked: false });
    expect(record()).toMatchObject({ [field]: 10 });
  });

  it.each(LIMITED)("%s: a limit of 0 allows nothing", async (kind, _field, limit) => {
    customer({ plan: { [limit!]: 0 } });
    used({});
    await expect(meterAndCharge("a", kind, 1)).rejects.toBeInstanceOf(QuotaExceededError);
  });

  it.each(KINDS.filter(([kind]) => kind !== "VAPI_CALL"))("%s: without a limit it is still counted", async (kind, field) => {
    customer();
    used({});
    await meterAndCharge("a", kind, 1_000);
    expect(record()).toMatchObject({ ...COUNTERS, [field]: 1_000 });
  });

  it("calls fall back to the plan's older limit", async () => {
    customer();
    used({ callsMade: 5 });
    await expect(meterAndCharge("a", "VAPI_CALL", 1)).rejects.toMatchObject({ limit: 5 });
  });

  it("last month's use and another customer's don't count", async () => {
    customer({ plan: { maxEmailsPerMonth: 1 } });
    customer({ id: "b", plan: { maxEmailsPerMonth: 1 } });
    used({ emailsSent: 1 }, "a", new Date(month().getFullYear(), month().getMonth() - 1, 1));
    used({ emailsSent: 1 }, "b");
    used({});
    await meterAndCharge("a", "EMAIL", 1);
    expect([record("a")!.emailsSent, record("b")!.emailsSent]).toEqual([1, 1]);
  });

  it("without a subscription nothing is allowed", async () => {
    db.seed("organization", { id: "a", status: "ACTIVE", gdprDeletedAt: null });
    for (const [kind] of KINDS) await expect(meterAndCharge("a", kind, 1)).rejects.toBeInstanceOf(QuotaExceededError);
    expect(db.rows("usageRecord")).toEqual([]);
  });

  it.each(["PAST_DUE", "SUSPENDED", "CANCELED"])("%s: new calls and emails are refused, use that has happened is counted", async (status) => {
    customer({ org: { status } });
    used({});
    for (const kind of ["VAPI_CALL", "EMAIL"] as const) {
      await expect(meterAndCharge("a", kind, 1)).rejects.toMatchObject({ blocked: true });
    }
    for (const kind of ["PLACES", "GEMINI_TOKEN", "VAPI_SPEND_CENTS"] as const) await meterAndCharge("a", kind, 3);
    expect(record()).toMatchObject({ callsMade: 0, emailsSent: 0, placesScraped: 3, aiTokens: 3, vapiSpendCents: 3 });
  });

  it("our own email to a blocked customer is counted, also over the limit", async () => {
    customer({ org: { status: "PAST_DUE" }, plan: { maxEmailsPerMonth: 1 } });
    used({ emailsSent: 1 });
    await meterAndCharge("a", "EMAIL", 1, { evenIfBlocked: true });
    expect(record()!.emailsSent).toBe(2);
  });

  it("a customer who is being deleted is refused everything", async () => {
    customer({ org: { gdprDeletedAt: new Date() } });
    used({});
    for (const [kind] of KINDS) {
      await expect(meterAndCharge("a", kind, 1, { evenIfBlocked: true })).rejects.toMatchObject({ blocked: true });
    }
    expect(record()).toMatchObject(COUNTERS);
  });
});

describe("assertWithinQuota and recordUsage", () => {
  it.each([["call", "callsMade", 5], ["lead", "leadsScraped", 7]] as const)("%s: up to the limit, not above it", async (kind, field, limit) => {
    customer();
    used({ [field]: limit - 2 });
    await expect(assertWithinQuota("a", kind, 2)).resolves.toEqual({ leadsLeft: null });
    await recordUsage("a", kind, 2);
    expect(record()![field]).toBe(limit);
    await expect(assertWithinQuota("a", kind)).rejects.toMatchObject({ status: 429, blocked: false });
  });

  it.each([
    ["no subscription", () => db.seed("organization", { id: "a", status: "ACTIVE", gdprDeletedAt: null }), false],
    ["overdue", () => customer({ org: { status: "PAST_DUE" } }), true],
    ["being deleted", () => customer({ org: { gdprDeletedAt: new Date() } }), true],
  ])("%s: 402", async (_what, seed, blocked) => {
    seed();
    const err = await assertWithinQuota("a", "call").catch((e) => e);
    expect(err).toBeInstanceOf(QuotaError);
    expect(err).toMatchObject({ status: 402, blocked });
  });
});

describe("seats", () => {
  const people = (n: number) => db.seed("user", ...Array.from({ length: n }, (_, i) => ({ id: `p${i}`, organizationId: "a", deletedAt: null })));

  it("open invitations take a seat too", async () => {
    customer({ plan: { seatLimit: 3 } });
    people(1);
    await assertSeatAvailable("a", undefined, 1);
    await expect(assertSeatAvailable("a", undefined, 2)).rejects.toMatchObject({ current: 3, limit: 3, status: 402 });
  });

  it("no limit, or no plan yet, allows more", async () => {
    people(50);
    await assertSeatAvailable("a");
    customer();
    await assertSeatAvailable("a");
    await assertSeatAvailableForLimit("a", null);
    await expect(assertSeatAvailableForLimit("a", 50)).rejects.toBeInstanceOf(SeatLimitExceededError);
    await assertSeatAvailableForLimit("a", 51);
  });
});

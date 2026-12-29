/**
 * CAL-124: which organisations are blocked, and what the shared quota functions
 * then refuse. Real `shared/src/quota`, fake database.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { fakeOrgDb } from "./_helpers/fake-org-db";

vi.mock("../shared/src/prisma/index.ts", async () => ({
  default: (await import("./_helpers/fake-org-db")).fakeOrgDb(),
}));

import {
  assertWithinQuota,
  findBlockedOrgs,
  isOrgBlocked,
  meterAndCharge,
  type MeterKind,
} from "../shared/src/quota/index";

const db = fakeOrgDb();
const BLOCKED = ["PAST_DUE", "SUSPENDED", "CANCELED"];
const OPEN = ["ACTIVE", "TRIAL", "PAUSED_NO_CREDIT"];
const PLAN = { id: "plan", monthlyCallQuota: 100, monthlyLeadQuota: 100 };
const COUNTERS: [MeterKind, string, "before" | "after"][] = [
  ["VAPI_CALL", "callsMade", "before"],
  ["EMAIL", "emailsSent", "before"],
  ["PLACES", "placesScraped", "after"],
  ["GEMINI_TOKEN", "aiTokens", "after"],
  ["API_CALL", "apiCallsThisMonth", "after"],
  ["VAPI_SPEND_CENTS", "vapiSpendCents", "after"],
];

function seed(status: string, gdprDeletedAt: Date | null = null, id = "org") {
  db.seed("organization", { id, status, gdprDeletedAt });
  db.seed("subscription", { id: `sub-${id}`, organizationId: id, planId: PLAN.id });
}
const used = (field: string) => db.rows("usageRecord")[0]?.[field] ?? 0;

beforeEach(() => {
  db.reset();
  db.seed("plan", PLAN);
});

describe("isOrgBlocked", () => {
  it.each(BLOCKED)("%s: true", async (status) => {
    seed(status);
    await expect(isOrgBlocked("org")).resolves.toBe(true);
  });
  it.each(OPEN)("%s: false, but true once marked for deletion", async (status) => {
    seed(status);
    seed(status, new Date(), "marked");
    await expect(isOrgBlocked("org")).resolves.toBe(false);
    await expect(isOrgBlocked("marked")).resolves.toBe(true);
  });
  it("is true for an unknown organisation and throws if the lookup fails", async () => {
    await expect(isOrgBlocked("missing")).resolves.toBe(true);
    db.failOnce("organization", "findMany");
    await expect(isOrgBlocked("missing")).rejects.toThrow("database unavailable");
  });
});

describe("findBlockedOrgs", () => {
  it("returns the blocked, deleted and unknown ones", async () => {
    seed("ACTIVE", null, "a");
    seed("SUSPENDED", null, "b");
    seed("TRIAL", new Date(), "c");
    await expect(findBlockedOrgs(["a", "b", "c", "d"])).resolves.toEqual(new Set(["b", "c", "d"]));
  });
  it("asks nothing for an empty list", async () => {
    db.failOnce("organization", "findMany");
    await expect(findBlockedOrgs([])).resolves.toEqual(new Set());
  });
});

describe("assertWithinQuota", () => {
  it.each(BLOCKED)("%s: refuses with 402 and writes nothing", async (status) => {
    seed(status);
    await expect(assertWithinQuota("org", "call")).rejects.toMatchObject({ status: 402, blocked: true });
    await expect(assertWithinQuota("org", "lead")).rejects.toMatchObject({ status: 402, blocked: true });
    expect(db.writes).toEqual([]);
  });
  it.each(OPEN)("%s: allows, and a full quota isn't reported as blocked", async (status) => {
    seed(status);
    await expect(assertWithinQuota("org", "call")).resolves.toEqual({ leadsLeft: status === "TRIAL" ? 50 : null });
    await expect(assertWithinQuota("org", "call", 101)).rejects.toMatchObject({ status: 429, blocked: false });
  });
});

describe("meterAndCharge", () => {
  for (const [kind, field, charged] of COUNTERS) {
    it.each(BLOCKED)(`${kind}, %s: ${charged === "before" ? "refused, nothing added" : "recorded"}`, async (status) => {
      seed(status);
      const result = meterAndCharge("org", kind, 3);
      if (charged === "before") {
        await expect(result).rejects.toMatchObject({ name: "QuotaExceededError", status: 429, blocked: true });
        expect(db.writes).toEqual([]);
      } else {
        await result;
        expect(used(field)).toBe(3);
      }
    });
    it.each(OPEN)(`${kind}, %s: recorded`, async (status) => {
      seed(status);
      await meterAndCharge("org", kind, 3);
      expect(used(field)).toBe(3);
    });
    it(`${kind}: refused for a deleted organisation, even with evenIfBlocked`, async () => {
      seed("ACTIVE", new Date());
      await expect(meterAndCharge("org", kind, 1, { evenIfBlocked: true })).rejects.toMatchObject({ blocked: true });
      expect(db.writes).toEqual([]);
    });
  }

  it.each(BLOCKED)("evenIfBlocked, %s: our own email is recorded, also over the limit (CAL-261)", async (status) => {
    db.reset();
    db.seed("plan", { ...PLAN, maxEmailsPerMonth: 1 });
    seed(status);
    await meterAndCharge("org", "EMAIL", 1, { evenIfBlocked: true });
    expect(used("emailsSent")).toBe(1);
    await meterAndCharge("org", "EMAIL", 1, { evenIfBlocked: true });
    expect(used("emailsSent")).toBe(2);
  });
  it("the customer's own email is refused over the limit, and our own emails count towards it", async () => {
    db.reset();
    db.seed("plan", { ...PLAN, maxEmailsPerMonth: 1 });
    seed("ACTIVE");
    await meterAndCharge("org", "EMAIL", 1, { evenIfBlocked: true });
    await expect(meterAndCharge("org", "EMAIL", 1)).rejects.toMatchObject({ kind: "EMAIL", blocked: false });
    expect(used("emailsSent")).toBe(1);
  });
});

describe("a trial's limits are for its whole life (CAL-076)", () => {
  const earlier = (callsMade: number, leadsScraped: number, organizationId = "org") =>
    db.seed("usageRecord", { id: `old-${organizationId}`, organizationId, periodStart: new Date(2025, 0, 1), callsMade, leadsScraped });

  it("counts every month, and says how many leads are left", async () => {
    seed("TRIAL");
    earlier(24, 45);
    earlier(99, 99, "other");
    await expect(assertWithinQuota("org", "call")).resolves.toEqual({ leadsLeft: 5 });
    await expect(assertWithinQuota("org", "call", 2)).rejects.toMatchObject({ status: 429, trial: true, blocked: false });
    await expect(assertWithinQuota("org", "lead", 5)).resolves.toEqual({ leadsLeft: 5 });
    await expect(assertWithinQuota("org", "lead", 6)).rejects.toMatchObject({ trial: true });
  });

  it("a customer keeps the plan's monthly limits", async () => {
    seed("ACTIVE");
    earlier(5000, 5000);
    await expect(assertWithinQuota("org", "call", 100)).resolves.toEqual({ leadsLeft: null });
    await expect(assertWithinQuota("org", "call", 101)).rejects.toMatchObject({ trial: false });
  });
});

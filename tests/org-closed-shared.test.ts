/**
 * CAL-070 test 1: the shared checks that stop an organisation being deleted.
 * Real `shared/src/quota` and `shared/src/auth`, fake database.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import jwt from "jsonwebtoken";
import { MARKED_AT } from "../services/calling-service/src/__tests__/helpers/closedOrgDb";

const h = vi.hoisted(() => ({ db: undefined as any }));
vi.mock("../shared/src/prisma/index.ts", async () => {
  const { createDb } = await import("../services/calling-service/src/__tests__/helpers/closedOrgDb");
  h.db = createDb();
  return { default: h.db.prisma, prisma: h.db.prisma, rawPrisma: h.db.prisma };
});

import { isOrgClosed, meterAndCharge, assertWithinQuota, type MeterKind, type UsageKind } from "../shared/src/quota/index";
import { checkTenantSession } from "../shared/src/auth/index";

const ORG = "org-a";
const PLAN = {
  id: "plan-1",
  monthlyCallQuota: 100,
  monthlyLeadQuota: 100,
  maxCallsPerMonth: 100,
  maxPlacesPerMonth: 100,
  maxGeminiTokensPerMonth: 100,
  maxEmailsPerMonth: 100,
  maxApiCallsPerMonth: 100,
};
const SECRET = "org-closed-test-secret-0123456789";

beforeEach(() => {
  h.db.reset();
  h.db.seed("plan", PLAN);
  h.db.seed("organization", { id: ORG, status: "ACTIVE", gdprDeletedAt: null });
  h.db.seed("subscription", { id: "sub-a", organizationId: ORG, planId: PLAN.id });
  process.env.NEXTAUTH_SECRET = SECRET;
});

const mark = () => void (h.db.row("organization", ORG).gdprDeletedAt = MARKED_AT);

describe("isOrgClosed", () => {
  it("is false for an organisation that is not marked and true once it is", async () => {
    await expect(isOrgClosed(ORG)).resolves.toBe(false);
    mark();
    await expect(isOrgClosed(ORG)).resolves.toBe(true);
  });

  it("is true when there is no such organisation", async () => {
    await expect(isOrgClosed("org-missing")).resolves.toBe(true);
  });

  it("throws when the lookup fails, so the caller stops", async () => {
    h.db.failures.set("organization.findUnique", new Error("pool timeout"));
    await expect(isOrgClosed(ORG)).rejects.toThrow("pool timeout");
  });
});

describe("meterAndCharge", () => {
  const KINDS: [MeterKind, string][] = [
    ["VAPI_CALL", "callsMade"],
    ["PLACES", "placesScraped"],
    ["GEMINI_TOKEN", "aiTokens"],
    ["EMAIL", "emailsSent"],
    ["API_CALL", "apiCallsThisMonth"],
    ["VAPI_SPEND_CENTS", "vapiSpendCents"],
  ];

  it.each(KINDS)("%s: refuses a marked organisation and adds no usage", async (kind) => {
    mark();
    await expect(meterAndCharge(ORG, kind, 3)).rejects.toMatchObject({
      name: "QuotaExceededError",
      kind,
      current: 0,
      limit: 0,
      units: 3,
      status: 429,
    });
    expect(h.db.writes).toEqual([]);
  });

  it.each(KINDS)("%s: control, the same charge is counted when not marked", async (kind, field) => {
    await meterAndCharge(ORG, kind, 3);
    expect(h.db.table("usageRecord")).toEqual([expect.objectContaining({ organizationId: ORG, [field]: 3 })]);
  });

  it("another organisation's mark changes nothing", async () => {
    h.db.seed("organization", { id: "org-b", status: "ACTIVE", gdprDeletedAt: MARKED_AT });
    h.db.seed("subscription", { id: "sub-b", organizationId: "org-b", planId: PLAN.id });
    await expect(meterAndCharge(ORG, "EMAIL", 1)).resolves.toBeUndefined();
    await expect(meterAndCharge("org-b", "EMAIL", 1)).rejects.toMatchObject({ name: "QuotaExceededError" });
    expect(h.db.table("usageRecord").map((r: any) => r.organizationId)).toEqual([ORG]);
  });
});

describe("assertWithinQuota", () => {
  const KINDS: UsageKind[] = ["call", "lead", "aiToken"];

  it.each(KINDS)("%s: refuses a marked organisation with 402 and writes nothing", async (kind) => {
    mark();
    await expect(assertWithinQuota(ORG, kind)).rejects.toMatchObject({ name: "QuotaError", status: 402 });
    expect(h.db.writes).toEqual([]);
  });

  it.each(KINDS)("%s: control, allowed when not marked", async (kind) => {
    await expect(assertWithinQuota(ORG, kind)).resolves.toHaveProperty("leadsLeft");
    expect(h.db.written()).toContain("usageRecord.createMany");
  });
});

describe("checkTenantSession", () => {
  const STATUSES = ["TRIAL", "ACTIVE", "PAST_DUE", "SUSPENDED", "CANCELED"];

  async function session(status: string) {
    h.db.row("organization", ORG).status = status;
    h.db.seed("user", {
      id: "user-a",
      organizationId: ORG,
      role: "ADMIN",
      tokenVersion: 0,
      emailVerified: true,
    });
    const token = jwt.sign(
      { userId: "user-a", organizationId: ORG, email: "a@acme.test", role: "ADMIN", tokenVersion: 0 },
      SECRET
    );
    return checkTenantSession(h.db.prisma, `Bearer ${token}`);
  }

  it.each(STATUSES)("%s and marked: reports CANCELED and deletionRequested", async (status) => {
    mark();
    await expect(session(status)).resolves.toMatchObject({ ok: true, orgStatus: "CANCELED", deletionRequested: true });
  });

  it.each(STATUSES)("%s and not marked: the status is unchanged", async (status) => {
    await expect(session(status)).resolves.toMatchObject({ ok: true, orgStatus: status, deletionRequested: false });
  });
});

it("reads the bearer token as the gateway does: everything after the scheme (CAL-094)", async () => {
  h.db.seed("user", { id: "u-94", organizationId: ORG, role: "ADMIN", tokenVersion: 0, emailVerified: true });
  const token = jwt.sign({ userId: "u-94", organizationId: ORG, role: "ADMIN", tokenVersion: 0 }, SECRET);
  const check = async (header: string) => (await checkTenantSession(h.db.prisma, header)).ok;
  expect(await check(`Bearer ${token}`)).toBe(true);
  expect(await check(`Bearer  ${token} `)).toBe(true);
  expect(await check(`Bearer ${token} x`)).toBe(false);
  expect(await check("Bearer ")).toBe(false);
});

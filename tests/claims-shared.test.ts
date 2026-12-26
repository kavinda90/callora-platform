/**
 * CAL-081 — the states of a ContactAttempt, the unit that goes with it, and the
 * lead it belongs to. Real `shared/src/claims` and quota on a fake database,
 * which has no locks: concurrency is checked on a real Postgres.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { fakeOrgDb } from "./_helpers/fake-org-db";

vi.mock("../shared/src/prisma/index.ts", async () => ({
  default: (await import("./_helpers/fake-org-db")).fakeOrgDb(),
}));

import { claimStep, expireClaims, markAccepted, markUnknown, releaseStep, UNKNOWN_KEEPS_UNIT } from "../shared/src/claims/index";
import { chargeInTx, meterAndCharge } from "../shared/src/quota/index";

const db = fakeOrgDb();
const tx = db as unknown as Parameters<typeof claimStep>[0];

const STEP = {
  organizationId: "org",
  channel: "CALL" as const,
  stepKey: "lead:l1:1",
  destination: "+14155550101",
  units: 1,
  campaignId: "c1",
  leadId: "l1",
};

beforeEach(() => {
  db.reset();
  db.seed("plan", { id: "plan", monthlyCallQuota: 100, maxCallsPerMonth: 100 });
  db.seed("organization", { id: "org", status: "ACTIVE", gdprDeletedAt: null });
  db.seed("subscription", { id: "sub", organizationId: "org", planId: "plan" });
  db.seed("lead", { id: "l1", organizationId: "org", status: "CALLING", callAttempts: 1 });
});
afterEach(() => vi.useRealTimers());

async function claim(overrides: Partial<typeof STEP> = {}) {
  const id = await claimStep(tx, { ...STEP, ...overrides });
  if (id) await chargeInTx(tx, "org", "VAPI_CALL", overrides.units ?? 1);
  return id;
}
const attempt = () => db.rows("contactAttempt")[0];
const used = () => db.rows("usageRecord").reduce((n, r) => n + r.callsMade, 0);
const lead = () => db.row("lead", "l1")!;

describe("claimStep", () => {
  it("claims a step once", async () => {
    await expect(claim()).resolves.toEqual(expect.any(String));
    await expect(claim()).resolves.toBeNull();
    expect(db.rows("contactAttempt")).toHaveLength(1);
    expect(attempt()).toMatchObject({ state: "CLAIMED", stepKey: STEP.stepKey, units: 1 });
    expect(used()).toBe(1);
  });

  it("claims a released step again, in the same row", async () => {
    db.seed("contactAttempt", { id: "a1", ...STEP, state: "RELEASED", units: 0, vendorId: null });
    await expect(claim()).resolves.toBe("a1");
    expect(attempt()).toMatchObject({ state: "CLAIMED", units: 1, settledAt: null });
  });

  it.each(["CLAIMED", "ACCEPTED", "UNKNOWN"])("does not take over a %s step", async (state) => {
    db.seed("contactAttempt", { id: "a1", ...STEP, state });
    await expect(claim()).resolves.toBeNull();
    expect(attempt().state).toBe(state);
  });

  it("does not reclaim a released step of another organisation", async () => {
    db.seed("contactAttempt", { id: "a1", ...STEP, organizationId: "other", state: "RELEASED" });
    await expect(claim()).resolves.toBeNull();
    expect(attempt().state).toBe("RELEASED");
  });
});

describe("settling", () => {
  const seed = (state: string, more: Record<string, unknown> = {}) => {
    db.seed("contactAttempt", { id: "a1", ...STEP, state, claimedAt: new Date(), ...more });
    db.seed("usageRecord", { id: "u", organizationId: "org", periodStart: month(new Date()), callsMade: 1 });
  };
  const month = (d: Date) => new Date(d.getFullYear(), d.getMonth(), 1);

  it.each(["CLAIMED", "UNKNOWN"])("accepts a %s attempt once", async (state) => {
    seed(state);
    await expect(markAccepted(tx, "a1", "v1")).resolves.toBe(true);
    await expect(markAccepted(tx, "a1", "v2")).resolves.toBe(false);
    expect(attempt()).toMatchObject({ state: "ACCEPTED", vendorId: "v1" });
  });

  it("does not accept a released attempt", async () => {
    seed("RELEASED");
    await expect(markAccepted(tx, "a1", "v1")).resolves.toBe(false);
  });

  it("marks a claim unknown once, keeps its unit and holds the lead", async () => {
    seed("CLAIMED");
    await expect(markUnknown(tx, "a1")).resolves.toBe(true);
    await expect(markUnknown(tx, "a1")).resolves.toBe(false);
    expect(UNKNOWN_KEEPS_UNIT).toBe(true);
    expect(attempt()).toMatchObject({ state: "UNKNOWN", units: 1 });
    expect(used()).toBe(1);
    expect(lead().status).toBe("CALL_UNKNOWN");
  });

  it.each(["ACCEPTED", "RELEASED"])("never turns a %s attempt into unknown", async (state) => {
    seed(state);
    await expect(markUnknown(tx, "a1")).resolves.toBe(false);
    expect(lead().status).toBe("CALLING");
  });

  it.each([
    ["was re-armed", { status: "PENDING_FOLLOWUP" }],
    ["is on a newer attempt", { callAttempts: 2 }],
  ])("leaves a lead that %s", async (_what, change) => {
    seed("CLAIMED");
    await db.$transaction(async (t: any) => t.lead.update({ where: { id: "l1" }, data: change }));
    const before = lead();
    await markUnknown(tx, "a1");
    expect(lead()).toEqual(before);
  });

  it("leaves the lead of an outreach call", async () => {
    seed("CLAIMED", { campaignId: null });
    await markUnknown(tx, "a1");
    expect(lead().status).toBe("CALLING");
  });

  it("releases once and gives the unit back", async () => {
    seed("CLAIMED");
    await expect(releaseStep(tx, "a1")).resolves.toBe(true);
    await expect(releaseStep(tx, "a1")).resolves.toBe(false);
    expect(attempt()).toMatchObject({ state: "RELEASED", units: 0 });
    expect(used()).toBe(0);
  });

  it.each(["ACCEPTED", "UNKNOWN"])("does not release a %s attempt", async (state) => {
    seed(state);
    await expect(releaseStep(tx, "a1")).resolves.toBe(false);
    expect(used()).toBe(1);
  });

  it("returns the unit to the month it came from", async () => {
    vi.useFakeTimers({ now: new Date(2026, 11, 31, 23, 59, 59), toFake: ["Date"] });
    const id = (await claim())!;
    vi.setSystemTime(new Date(2027, 0, 1, 0, 0, 5));
    await meterAndCharge("org", "VAPI_CALL", 1);
    await releaseStep(tx, id);
    expect(db.rows("usageRecord").map((r) => r.callsMade)).toEqual([0, 1]);
  });
});

describe("expireClaims", () => {
  it("turns only old claims into unknown", async () => {
    const old = new Date(Date.now() - 180_000);
    db.seed("contactAttempt", { id: "a1", ...STEP, state: "CLAIMED", claimedAt: old });
    db.seed("contactAttempt", { id: "a2", ...STEP, stepKey: "lead:l2:1", state: "CLAIMED", claimedAt: new Date() });
    db.seed("contactAttempt", { id: "a3", ...STEP, stepKey: "lead:l3:1", state: "ACCEPTED", claimedAt: old });
    await expect(expireClaims(120_000)).resolves.toBe(1);
    expect(db.rows("contactAttempt").map((a) => a.state)).toEqual(["UNKNOWN", "CLAIMED", "ACCEPTED"]);
    expect(lead().status).toBe("CALL_UNKNOWN");
  });
});

describe("chargeInTx", () => {
  it("checks the organisation even when there is nothing to charge", async () => {
    await expect(chargeInTx(tx, "org", "VAPI_CALL", 0)).resolves.toBeUndefined();
    expect(db.writes).toEqual([]);
    await db.$transaction(async (t: any) => t.organization.update({ where: { id: "org" }, data: { status: "SUSPENDED" } }));
    await expect(chargeInTx(tx, "org", "VAPI_CALL", 0)).rejects.toMatchObject({ blocked: true });
  });

  it("stops at the limit", async () => {
    await meterAndCharge("org", "VAPI_CALL", 99);
    await expect(meterAndCharge("org", "VAPI_CALL", 2)).rejects.toMatchObject({ current: 99, limit: 100, blocked: false });
    await meterAndCharge("org", "VAPI_CALL", 1);
    await expect(meterAndCharge("org", "VAPI_CALL", 1)).rejects.toMatchObject({ current: 100 });
    expect(used()).toBe(100);
  });
});

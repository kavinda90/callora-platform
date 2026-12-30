/** CAL-167 — the customer sees why Callora paused or stopped a campaign. */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@callora/shared", async () => ({
  ...(await vi.importActual<object>("@callora/shared")),
  prisma: (await vi.importActual<any>("../../../../tests/_helpers/fake-org-db")).fakeOrgDb(),
  reportError: vi.fn(),
}));
vi.mock("../lib/queue.js", () => ({ callQueue: {} }));

import { prisma } from "@callora/shared";
import { stopRun } from "../lib/campaignRun.js";
import { quotaPause, recordRun, stopReason } from "../lib/stopReason.js";

// The class that assertWithinQuota really throws.
vi.mock("../../../../shared/src/prisma/index", () => ({ default: {} }));

type Row = Record<string, unknown>;
const db = prisma as unknown as {
  reset(): void;
  seed(model: string, row: Row): void;
  row(model: string, id: string): Row | undefined;
  rows(model: string): Row[];
  failOnce(model: string, op: string): void;
};
const campaign = (status: string, organizationId = "a") => ({ id: "c", organizationId, status });
const audit = (action: string, minute: number, organizationId = "a") =>
  db.seed("auditLog", { id: `${action}${minute}`, entity: "Campaign", entityId: "c", organizationId, action, createdAt: new Date(2026, 0, 1, 0, minute) });

beforeEach(() => {
  db.reset();
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});

describe("stopReason", () => {
  it("gives the newest reason of the state it is in", async () => {
    audit("WORK_PAUSED_SPEND_CAP", 1);
    audit("WORK_PAUSED_CALL_QUOTA", 2);
    audit("WORK_STOPPED_NO_NUMBER", 3);
    await expect(stopReason(campaign("PAUSED_QUOTA"))).resolves.toMatch(/calls or call minutes for this month are used up/);
    await expect(stopReason(campaign("STOPPED"))).resolves.toMatch(/no phone number to call from/);
  });

  it.each(["RUNNING", "COMPLETED", "CANCELLED", "DRAFT"])("%s: nothing", async (status) => {
    audit("WORK_PAUSED_CALL_QUOTA", 1);
    await expect(stopReason(campaign(status))).resolves.toBeNull();
  });

  it("an older reason is out of date once a new run has started", async () => {
    audit("WORK_PAUSED_CALL_QUOTA", 1);
    audit("CAMPAIGN_RUN_STARTED", 2);
    await expect(stopReason(campaign("PAUSED_QUOTA"))).resolves.toBeNull();
  });

  it("not another campaign's", async () => {
    db.seed("auditLog", { id: "z", entity: "Campaign", entityId: "other", organizationId: "a", action: "WORK_PAUSED_CALL_QUOTA", createdAt: new Date() });
    await expect(stopReason(campaign("PAUSED_QUOTA"))).resolves.toBeNull();
  });

  it("never reads another organisation's, and knows nothing without a record", async () => {
    audit("WORK_PAUSED_CALL_QUOTA", 1, "b");
    await expect(stopReason(campaign("PAUSED_QUOTA"))).resolves.toBeNull();
  });

  it("a failed read doesn't break the page", async () => {
    audit("WORK_PAUSED_CALL_QUOTA", 1);
    db.failOnce("auditLog", "findFirst");
    await expect(stopReason(campaign("PAUSED_QUOTA"))).resolves.toBeNull();
  });
});

it.each([
  [["Monthly call quota exceeded", 429], "WORK_PAUSED_CALL_QUOTA"],
  [["No subscription", 402], "WORK_PAUSED_NO_PLAN"],
  [["Organization is blocked", 402, true], "WORK_PAUSED_ORG_BLOCKED"],
  [["The trial's calls are used up", 429, false, true], "WORK_PAUSED_TRIAL_CALL_CAP"],
])("quota refusal %j: %s", async (args, action) => {
  const { QuotaError } = await vi.importActual<any>("../../../../shared/src/quota/index");
  expect(quotaPause(new QuotaError(...args))).toBe(action);
});

it("any other error: the plan wasn't checked", () => {
  expect(quotaPause(new Error("database"))).toBe("WORK_PAUSED_CHECK_FAILED");
});

describe("stopRun", () => {
  const seed = (status: string) => db.seed("campaign", { id: "c", organizationId: "a", jobId: "j", status });

  it("records why, once", async () => {
    seed("RUNNING");
    await stopRun("c", "a", "j", "WORK_STOPPED_NO_NUMBER");
    await stopRun("c", "a", "j");
    expect(db.row("campaign", "c")!.status).toBe("STOPPED");
    expect(db.rows("auditLog").map((a) => a.action)).toEqual(["WORK_STOPPED_NO_NUMBER"]);
  });

  it.each([["CANCELLED", "a", "j"], ["RUNNING", "b", "j"], ["RUNNING", "a", "old"]])("%s, organisation %s, run %s: nothing changes, nothing recorded", async (status, org, job) => {
    seed(status);
    await stopRun("c", org, job);
    expect(db.row("campaign", "c")!.status).toBe(status);
    expect(db.rows("auditLog")).toEqual([]);
  });

  it("recording never throws", async () => {
    db.failOnce("auditLog", "create");
    await expect(recordRun("c", "a", "WORK_STOPPED_UNAVAILABLE")).resolves.toBeUndefined();
  });
});

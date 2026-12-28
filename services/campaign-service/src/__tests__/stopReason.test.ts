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
import { recordStop, stopReason } from "../lib/stopReason.js";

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
    await expect(stopReason(campaign("PAUSED_QUOTA"))).resolves.toMatch(/calls for this month are used up/);
    await expect(stopReason(campaign("STOPPED"))).resolves.toMatch(/no phone number to call from/);
  });

  it.each(["RUNNING", "COMPLETED", "CANCELLED", "DRAFT"])("%s: nothing", async (status) => {
    audit("WORK_PAUSED_CALL_QUOTA", 1);
    await expect(stopReason(campaign(status))).resolves.toBeNull();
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
    await expect(recordStop("c", "a", "WORK_STOPPED_UNAVAILABLE")).resolves.toBeUndefined();
  });
});

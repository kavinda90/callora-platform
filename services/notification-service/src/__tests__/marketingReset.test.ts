/** CAL-169 — while marketing email is off, nothing stored can start by itself later. */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { prisma } from "@callora/shared";
import { stopMarketingWhileOff } from "../lib/marketingReset.js";

const h = vi.hoisted(() => ({ campaigns: false, automations: false, reportError: vi.fn() }));
vi.mock("@callora/shared", async () => ({
  ...(await vi.importActual<object>("@callora/shared")),
  prisma: (await vi.importActual<any>("../../../../tests/_helpers/fake-org-db")).fakeOrgDb(),
  reportError: h.reportError,
}));
vi.mock("../lib/marketingSwitches.js", () => ({
  get EMAIL_CAMPAIGNS_ENABLED() {
    return h.campaigns;
  },
  get EMAIL_AUTOMATIONS_ENABLED() {
    return h.automations;
  },
}));

type Row = Record<string, any>;
const db = prisma as unknown as {
  reset(): void;
  seed(model: string, ...rows: Row[]): void;
  rows(model: string): Row[];
  snapshot(): Record<string, Row[]>;
  failOnce(model: string, op: string, error?: Error): void;
};
const DATE = new Date("2027-01-10T09:00:00Z");
const CAMPAIGNS = ["DRAFT", "SCHEDULED", "SENDING", "PAUSED", "SENT", "FAILED"];
const RUNS = ["RUNNING", "PAUSED", "COMPLETED", "FAILED"];
const by = (model: string, field: string) => Object.fromEntries(db.rows(model).map((r) => [r.id, r[field]]));

beforeEach(() => {
  h.campaigns = h.automations = false;
  h.reportError.mockClear();
  db.reset();
  for (const org of ["a", "b"]) {
    for (const status of CAMPAIGNS) {
      db.seed("emailCampaign", { id: `${org}-${status}`, organizationId: org, status, subject: "s", scheduledAt: DATE });
    }
    for (const status of RUNS) {
      db.seed("emailAutomationRun", { id: `${org}-${status}`, organizationId: org, status, currentStep: 2, context: { email: "x@y.test" } });
    }
    db.seed("emailAutomation", { id: `${org}-on`, organizationId: org, active: true, sequence: [1] });
    db.seed("emailAutomation", { id: `${org}-off`, organizationId: org, active: false, sequence: [1] });
  }
});

describe("both off", () => {
  it("pauses campaigns and runs and switches automations off; nothing else changes", async () => {
    await stopMarketingWhileOff();
    for (const org of ["a", "b"]) {
      expect(by("emailCampaign", "status")).toMatchObject({
        [`${org}-DRAFT`]: "DRAFT", [`${org}-SCHEDULED`]: "PAUSED", [`${org}-SENDING`]: "PAUSED",
        [`${org}-PAUSED`]: "PAUSED", [`${org}-SENT`]: "SENT", [`${org}-FAILED`]: "FAILED",
      });
      expect(by("emailAutomationRun", "status")).toMatchObject({
        [`${org}-RUNNING`]: "PAUSED", [`${org}-PAUSED`]: "PAUSED", [`${org}-COMPLETED`]: "COMPLETED", [`${org}-FAILED`]: "FAILED",
      });
    }
    expect(Object.values(by("emailAutomation", "active"))).toEqual([false, false, false, false]);
    expect(db.rows("emailCampaign").every((c) => c.scheduledAt === DATE && c.subject === "s")).toBe(true);
    expect(db.rows("emailAutomationRun").every((r) => r.currentStep === 2)).toBe(true);
  });

  it("deleted campaigns and automations are stopped too: their jobs don't look at the deletion", async () => {
    db.reset();
    db.seed("emailCampaign", { id: "c", organizationId: "a", status: "SENDING", deletedAt: DATE });
    db.seed("emailAutomation", { id: "au", organizationId: "a", active: true, deletedAt: DATE });
    await stopMarketingWhileOff();
    expect(by("emailCampaign", "status")).toEqual({ c: "PAUSED" });
    expect(by("emailAutomation", "active")).toEqual({ au: false });
  });

  it.each([
    ["emailCampaign", "findMany"],
    ["emailCampaign", "updateMany"],
    ["emailAutomation", "findMany"],
    ["emailAutomation", "updateMany"],
    ["emailAutomationRun", "updateMany"],
  ])("%s.%s fails once: reported, and everything else is still stopped", async (model, op) => {
    db.failOnce(model, op);
    await stopMarketingWhileOff();
    expect(h.reportError).toHaveBeenCalledTimes(1);
    const running = [
      ...db.rows("emailCampaign").filter((c) => ["SENDING", "SCHEDULED"].includes(c.status)),
      ...db.rows("emailAutomation").filter((a) => a.active),
      ...db.rows("emailAutomationRun").filter((r) => r.status === "RUNNING"),
    ];
    // A failed read misses one table, a failed write one organisation's rows.
    expect(running).toHaveLength(op === "findMany" ? (model === "emailCampaign" ? 4 : 2) : 1);
    await stopMarketingWhileOff();
    expect(db.rows("emailCampaign").some((c) => ["SENDING", "SCHEDULED"].includes(c.status))).toBe(false);
    expect(db.rows("emailAutomation").some((a) => a.active)).toBe(false);
  });

  it("one audit row per change and organisation, and none the second time", async () => {
    await stopMarketingWhileOff();
    const audit = db.rows("auditLog");
    expect(audit.every((r) => r.action === "WORK_PAUSED_EMAIL_OFF" && r.organizationId === r.targetOrganizationId)).toBe(true);
    for (const org of ["a", "b"]) {
      expect(audit.filter((r) => r.organizationId === org).map((r) => [r.entity, r.entityId, r.metadata])).toEqual([
        ["EmailCampaign", `${org}-SCHEDULED`, undefined],
        ["EmailCampaign", `${org}-SENDING`, undefined],
        ["EmailAutomation", null, { count: 1 }],
        ["EmailAutomationRun", null, { count: 1 }],
      ]);
    }
    const before = db.snapshot();
    await stopMarketingWhileOff();
    expect(db.snapshot()).toEqual(before);
  });
});

it("a switch that is on is left alone, each on its own", async () => {
  h.campaigns = h.automations = true;
  const before = db.snapshot();
  await stopMarketingWhileOff();
  expect(db.snapshot()).toEqual(before);

  h.automations = false;
  await stopMarketingWhileOff();
  expect(by("emailCampaign", "status")).toMatchObject({ "a-SENDING": "SENDING", "a-SCHEDULED": "SCHEDULED" });
  expect(by("emailAutomation", "active")["a-on"]).toBe(false);
  expect(by("emailAutomationRun", "status")["a-RUNNING"]).toBe("PAUSED");

  h.campaigns = false;
  h.automations = true;
  await prisma.emailAutomation.updateMany({ where: { id: "a-on" }, data: { active: true } });
  await stopMarketingWhileOff();
  expect(by("emailCampaign", "status")).toMatchObject({ "a-SENDING": "PAUSED" });
  expect(by("emailAutomation", "active")["a-on"]).toBe(true);
});

/** CAL-287 — what a customer sees of their limits, and when the AI is stopped. */
import { beforeEach, expect, it, vi } from "vitest";
import { prisma } from "@callora/shared";
import { planUsage } from "../services/usage.js";

vi.mock("@callora/shared", async () => ({
  ...(await vi.importActual<object>("@callora/shared")),
  prisma: (await vi.importActual<any>("../../../../tests/_helpers/fake-org-db")).fakeOrgDb(),
}));

type Row = Record<string, any>;
const db = prisma as unknown as { reset(): void; seed(model: string, ...rows: Row[]): void };
const NOW = new Date();
const month = { periodStart: new Date(NOW.getTime() - 1e6), periodEnd: new Date(NOW.getTime() + 1e6) };
const PLAN = { id: "p", monthlyCallQuota: 500, monthlyLeadQuota: 1000, maxCallsPerMonth: null, maxPlacesPerMonth: 3000, maxGeminiTokensPerMonth: 1000, maxEmailsPerMonth: 5000 };
const cap = (more: Row) => db.seed("spendCap", { id: "s", organizationId: "a", dailyCapCents: 100, monthlyCapCents: 1000, currentDayCents: 0, currentMonthCents: 0, lastDayResetAt: NOW, lastMonthResetAt: NOW, ...more });
function seed(plan: Row = {}, usage: Row | null = {}, org: Row = {}, sub: Row = {}) {
  db.reset();
  db.seed("plan", { ...PLAN, ...plan });
  db.seed("organization", { id: "a", status: "ACTIVE", gdprDeletedAt: null, ...org });
  db.seed("subscription", { id: "sub", organizationId: "a", planId: "p", status: "ACTIVE", stripeSubscriptionId: "sub_1", ...sub });
  db.seed("usageRecord", { id: "b", organizationId: "b", callsMade: 499, leadsScraped: 9, placesScraped: 9, emailsSent: 9, aiTokens: 9999, ...month });
  if (usage) db.seed("usageRecord", { id: "u", organizationId: "a", callsMade: 10, leadsScraped: 20, placesScraped: 60, emailsSent: 7, aiTokens: 250, ...month, ...usage });
}
beforeEach(() => seed());

it("the customer's own figures, searches instead of places, AI in percent", async () => {
  expect(await planUsage("a")).toEqual({
    items: [
      { key: "calls", used: 10, limit: 500 }, { key: "leads", used: 20, limit: 1000 },
      { key: "searches", used: 3, limit: 150 }, { key: "emails", used: 7, limit: 5000 },
    ],
    aiPercent: 25,
    aiStopped: null,
  });
});

it("nothing used yet, and another month's usage doesn't count", async () => {
  seed({}, { periodStart: new Date(0), periodEnd: new Date(1) });
  const usage = (await planUsage("a"))!;
  expect(usage.items.map((i) => i.used)).toEqual([0, 0, 0, 0]);
  expect([usage.aiPercent, usage.aiStopped]).toEqual([0, null]);
});

it.each<[string, () => void, string | null, number | null]>([
  ["one token left", () => seed({}, { aiTokens: 999 }), null, 99],
  ["the limit reached", () => seed({}, { aiTokens: 1000 }), "plan_limit", 100],
  ["over it", () => seed({}, { aiTokens: 5000 }), "plan_limit", 100],
  ["a plan without a limit", () => seed({ maxGeminiTokensPerMonth: null }, { aiTokens: 5000 }), null, null],
  ["today's spending limit", () => cap({ currentDayCents: 100 }), "spend_cap", 25],
  ["the month's spending limit", () => cap({ currentMonthCents: 1000 }), "spend_cap", 25],
  ["a trial's money", () => { seed({}, {}, { status: "TRIAL" }, { status: "TRIALING", stripeSubscriptionId: null }); cap({ currentMonthCents: 1000 }); }, "trial", 25],
  ["yesterday's spending", () => cap({ currentDayCents: 100, lastDayResetAt: new Date(NOW.getTime() - 2 * 864e5) }), null, 25],
])("the AI: %s", async (_what, given, stopped, percent) => {
  given();
  expect(await planUsage("a")).toMatchObject({ aiStopped: stopped, aiPercent: percent });
});

it("a trial: no monthly calls and leads, which it has once", async () => {
  seed({}, {}, { status: "TRIAL" }, { status: "TRIALING", stripeSubscriptionId: null });
  expect((await planUsage("a"))!.items.map((i) => i.key)).toEqual(["searches", "emails"]);
});

it("no plan: nothing to show", async () => {
  db.reset();
  expect(await planUsage("a")).toBeNull();
});

/** CAL-103: organisation A uses organisation B's campaign and blacklist entry. */
import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Router } from "express";

const h = vi.hoisted(() => ({
  db: null as unknown,
  findLeads: vi.fn(async () => [{ name: "Acme", phone: "+14155550100" }]),
  assertWithinQuota: vi.fn(async () => ({ leadsLeft: null })),
}));

type Row = Record<string, unknown>;
interface Db {
  prisma: unknown;
  reset(): void;
  seed(model: string, ...rows: Row[]): void;
  rows(model: string): Row[];
}
interface Helper {
  createTenantDb(): Db;
  call(router: Router, method: string, path: string, body?: unknown): Promise<{ status: number; body: unknown }>;
}

vi.mock("@callora/shared", async () => {
  const helper = await vi.importActual<Helper>("../../../../tests/_helpers/tenantDb");
  const db = helper.createTenantDb();
  h.db = db;
  // The digit comparison of shared/src/blacklist.ts, which the fake has no SQL for.
  const $queryRaw = async (_sql: unknown, organizationId: string, digits: string) =>
    db.rows("blacklist").filter(
      (b) => b.organizationId === organizationId && String(b.phoneNumber).replace(/[^0-9]+/g, "").includes(digits)
    );
  return {
    // The real phone parser and Blacklist comparison (CAL-097).
    ...(await vi.importActual<object>("../../../../tests/_stubs/callora-shared")),
    prisma: new Proxy(db.prisma as Record<string, unknown>, {
      get: (t, p: string) =>
        p === "$queryRaw" ? $queryRaw : p === "$transaction" ? (steps: Promise<unknown>[]) => Promise.all(steps) : t[p],
    }),
    assertWithinQuota: h.assertWithinQuota,
    // CAL-174: the checks of a search, allowing everything (geminiLimits.test.ts has them).
    assertPlanLimitLeft: async () => undefined,
    reserveSpend: async () => undefined,
    reserveGemini: async () => null,
    refusalAnswer: () => null,
    recordUsage: async () => undefined,
    isOrgClosed: async () => false,
    QuotaError: class extends Error {},
    QuotaExceededError: class extends Error {},
  };
});
vi.mock("../middleware/requireAuth.js", async (original) => ({
  ...(await original<object>()),
  authenticate: (req: { user?: unknown }, _res: unknown, next: () => void) => {
    req.user = { userId: "user-a", organizationId: "org-a", email: "a@a.test", role: "ADMIN" };
    next();
  },
}));
vi.mock("../services/places.js", () => ({ PlacesService: class { assertAvailable = async () => undefined; findLeads = h.findLeads; } }));
vi.mock("../services/gemini.js", () => ({ GeminiService: class {} }));
vi.mock("../services/enrichment.js", () => ({ enrichLead: async () => { throw new Error("off"); } }));
vi.mock("../services/leadScorer.js", () => ({ scoreLead: async () => null }));
vi.mock("../services/bestTimePredictor.js", () => ({ predictBestTime: async () => null }));

import internalRouter from "../routes/internal.js";
import blacklistRouter from "../routes/blacklist.js";

const call: Helper["call"] = async (...args) =>
  (await vi.importActual<Helper>("../../../../tests/_helpers/tenantDb")).call(...args);
const db = h.db as Db;

beforeEach(() => {
  db.reset();
  h.findLeads.mockClear();
  h.assertWithinQuota.mockClear();
  for (const [org, o] of [["org-a", "a"], ["org-b", "b"]]) {
    db.seed("campaign", { id: `campaign-${o}`, organizationId: org });
    db.seed("blacklist", { id: `block-${o}`, organizationId: org, phoneNumber: "+14155550199" });
  }
});

const scrape = (campaignId: string) =>
  call(internalRouter, "POST", "/scrape", { organizationId: "org-a", keyword: "k", location: "l", campaignId });

describe("POST /scrape", () => {
  it("another organisation's campaign is 404 like a missing one, before any cost", async () => {
    const theirs = await scrape("campaign-b");
    expect(theirs).toEqual({ status: 404, body: { error: "Campaign not found" } });
    expect(await scrape("nope")).toEqual(theirs);
    expect(h.assertWithinQuota).not.toHaveBeenCalled();
    expect(h.findLeads).not.toHaveBeenCalled();
    expect(db.rows("lead")).toEqual([]);
  });

  it("the organisation's own campaign gets the lead", async () => {
    expect((await scrape("campaign-a")).status).toBe(200);
    expect(db.rows("lead")).toMatchObject([{ campaignId: "campaign-a", organizationId: "org-a" }]);
  });
});

describe("POST /blacklist", () => {
  // Every call reads the list, for all customers on the same database (CAL-097).
  it.each(["1".repeat(65), { phone: "x" }, 4155550101])("refuses what can't be a phone number", async (phoneNumber) => {
    const before = db.rows("blacklist").length;
    expect((await call(blacklistRouter, "POST", "/", { phoneNumber })).status).toBe(400);
    expect(db.rows("blacklist")).toHaveLength(before);
  });
});

describe("DELETE /blacklist/:id", () => {
  it("another organisation's entry is 404 and stays", async () => {
    const before = db.rows("blacklist");
    const theirs = await call(blacklistRouter, "DELETE", "/block-b");
    expect(theirs).toEqual({ status: 404, body: { error: "Not found" } });
    expect(await call(blacklistRouter, "DELETE", "/nope")).toEqual(theirs);
    expect(db.rows("blacklist")).toEqual(before);
  });

  it("the caller's own entry is removed", async () => {
    expect((await call(blacklistRouter, "DELETE", "/block-a")).status).toBe(200);
    expect(db.rows("blacklist").map((r) => r.id)).toEqual(["block-b"]);
  });
});

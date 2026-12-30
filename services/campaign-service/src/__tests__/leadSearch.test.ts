/** CAL-193: a lead search needs a business type and a place, and its refusals reach the customer. */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { Router } from "express";

const h = vi.hoisted(() => {
  process.env.LEAD_SERVICE_URL = "http://lead.internal:4003";
  return { db: null as unknown };
});

interface Db {
  prisma: unknown;
  seed(model: string, ...rows: Record<string, unknown>[]): void;
  rows(model: string): Record<string, unknown>[];
}
interface Helper {
  createTenantDb(): Db;
  call(router: Router, method: string, path: string, body?: unknown): Promise<{ status: number; body: unknown }>;
}

vi.mock("@callora/shared", async () => {
  const helper = await vi.importActual<Helper>("../../../../tests/_helpers/tenantDb");
  const shared = await vi.importActual<Record<string, unknown>>("../../../../tests/_stubs/callora-shared");
  const db = helper.createTenantDb();
  h.db = db;
  return { ...shared, prisma: db.prisma };
});
vi.mock("../middleware/requireAuth.js", () => ({
  authenticate: (req: { user?: unknown }, _res: unknown, next: () => void) => {
    req.user = { userId: "user-a", organizationId: "org-a", email: "a@a.test", role: "ADMIN" };
    next();
  },
}));

import router from "../routes/campaigns.js";

const call: Helper["call"] = async (...args) =>
  (await vi.importActual<Helper>("../../../../tests/_helpers/tenantDb")).call(...args);
(h.db as Db).seed(
  "campaign",
  { id: "camp-a", organizationId: "org-a" },
  { id: "camp-b", organizationId: "org-b" },
);

const realFetch = globalThis.fetch;
const leadService = vi.fn();
const errorLog = vi.spyOn(console, "error").mockImplementation(() => undefined);
const search = { keyword: "dentists", location: "Austin", maxResults: 5 };

beforeEach(() => {
  leadService.mockReset().mockImplementation(async () => Response.json({ created: 2, skipped: 1, leadIds: ["x", "y"] }));
  errorLog.mockClear();
  // The helper reaches the router through fetch too.
  vi.stubGlobal("fetch", (url: string, init?: RequestInit) =>
    String(url).startsWith("http://lead.internal:4003/") ? leadService(url, init) : realFetch(url, init)
  );
});
afterEach(() => vi.unstubAllGlobals());

describe("POST /campaigns/:id/scrape", () => {
  it("passes the trimmed search on for the caller's own organisation", async () => {
    const res = await call(router, "POST", "/camp-a/scrape", {
      ...search, keyword: "  dentists ", organizationId: "org-b", campaignId: "camp-b",
    });
    expect(res).toMatchObject({ status: 200, body: { created: 2, skipped: 1 } });
    expect(leadService).toHaveBeenCalledTimes(1);
    expect(JSON.parse(leadService.mock.calls[0][1].body)).toEqual({
      organizationId: "org-a", campaignId: "camp-a", keyword: "dentists", location: "Austin", maxResults: 5,
    });
    // One row in the audit log, without what was searched for (CAL-308).
    const rows = (h.db as Db).rows("auditLog");
    expect(rows).toEqual([expect.objectContaining({ action: "LEAD_SEARCH", organizationId: "org-a", actorId: "user-a", entityId: "camp-a" })]);
    expect(JSON.stringify(rows)).not.toMatch(/dentists|Austin/);
  });

  it("another organisation's campaign is 404 and nothing is searched", async () => {
    expect((await call(router, "POST", "/camp-b/scrape", search)).status).toBe(404);
    expect(leadService).not.toHaveBeenCalled();
  });

  it.each([
    ["the old request", { limit: 20 }],
    ["no place", { keyword: "dentists" }],
    ["only spaces", { ...search, keyword: "   " }],
    ["an object", { ...search, location: { not: "" } }],
    ["a very long text", { ...search, keyword: "x".repeat(101) }],
  ])("%s is refused with a reason, before anything is searched", async (_name, body) => {
    const res = await call(router, "POST", "/camp-a/scrape", body);
    expect(res).toMatchObject({
      status: 400,
      body: { error: "invalid_search", explanation: expect.stringContaining("business type and a place") },
    });
    expect(leadService).not.toHaveBeenCalled();
  });

  it("100 characters are allowed", async () => {
    expect((await call(router, "POST", "/camp-a/scrape", { ...search, keyword: "x".repeat(100) })).status).toBe(200);
  });

  it("a refusal keeps its status and explanation", async () => {
    const refusal = { error: "spend_cap_exceeded", explanation: "Your spending limit is reached." };
    leadService.mockImplementation(async () => Response.json(refusal, { status: 429 }));
    expect(await call(router, "POST", "/camp-a/scrape", search)).toEqual({ status: 429, body: refusal });
  });

  it("when lead-service can't be reached, neither the answer nor the log holds its address", async () => {
    leadService.mockRejectedValue(new TypeError("connect ECONNREFUSED http://lead.internal:4003"));
    const res = await call(router, "POST", "/camp-a/scrape", search);
    expect(res).toMatchObject({ status: 503, body: { error: "lead_search_unavailable", explanation: expect.any(String) } });
    expect(JSON.stringify([res.body, errorLog.mock.calls])).not.toContain("lead.internal");
  });
});

describe("POST /campaigns", () => {
  it.each(["__DEMO__", "__outreach__", " __x"])("the app's own kind of name %j is refused (CAL-100)", async (name) => {
    const res = await call(router, "POST", "/", { name });
    expect(res).toMatchObject({ status: 400, body: { error: "invalid_name", explanation: expect.any(String) } });
  });

  it("other names are fine", async () => {
    expect((await call(router, "POST", "/", { name: "_Spring__sale" })).status).toBe(201);
  });
});

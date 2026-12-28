/** CAL-103: organisation A registers organisation B's Vapi number as its own. */
import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Router } from "express";

const h = vi.hoisted(() => ({ db: null as unknown }));

type Row = Record<string, unknown>;
interface Db {
  prisma: unknown;
  reset(): void;
  seed(model: string, ...rows: Row[]): void;
  rows(model: string): Row[];
  row(model: string, id: string): Row | undefined;
}
interface Helper {
  createTenantDb(): Db;
  call(router: Router, method: string, path: string, body?: unknown): Promise<{ status: number; body: unknown }>;
}

vi.mock("@callora/shared", async () => {
  const helper = await vi.importActual<Helper>("../../../../tests/_helpers/tenantDb");
  const db = helper.createTenantDb();
  h.db = db;
  return { ...(await (await import("./helpers/realPhone")).realPhone()), prisma: db.prisma, logger: { warn: () => {}, error: () => {} }, isOrgClosed: async () => false, isOrgBlocked: async () => false };
});
vi.mock("../middleware/requireAuth.js", async (original) => ({
  ...(await original<object>()),
  authenticate: (req: { user?: unknown }, _res: unknown, next: () => void) => {
    req.user = { userId: "user-a", organizationId: "org-a", email: "a@a.test", role: "ADMIN" };
    next();
  },
}));
vi.mock("../services/calendarSync.js", () => ({ buildAuthorizeUrl: vi.fn(), exchangeCodeForTokens: vi.fn() }));

import router from "../routes/callConfig.js";

const call: Helper["call"] = async (...args) =>
  (await vi.importActual<Helper>("../../../../tests/_helpers/tenantDb")).call(...args);
const db = h.db as Db;

beforeEach(() => {
  db.reset();
  db.seed("localPresenceNumber", { id: "local-a", organizationId: "org-a", vapiPhoneNumberId: "vapi-a-local" });
  db.seed("localPresenceNumber", { id: "local-b", organizationId: "org-b", vapiPhoneNumberId: "vapi-b-local" });
  db.seed("orgVapiNumber", { id: "n-b", organizationId: "org-b", vapiPhoneNumberId: "vapi-b-main" });
  db.seed("orgVapiNumber", { id: "n-a", organizationId: "org-a", vapiPhoneNumberId: "vapi-a-main" });
  db.seed("tenantProvisioning", { id: "p-b", organizationId: "org-b", vapiPhoneNumberId: "vapi-b-hosted" });
  db.seed("organization", { id: "org-b", vapiPhoneNumberId: "vapi-b-legacy" });
});

const number = (vapiPhoneNumberId: string) => ({ vapiPhoneNumberId, e164: "+14155550100", areaCode: "415" });
const theirs = ["vapi-b-local", "vapi-b-main", "vapi-b-hosted", "vapi-b-legacy"];

it.each([
  ["availabilityRule", "/availability"],
  ["pricingItem", "/pricing"],
  ["escalationRoute", "/escalation"],
  ["promptVariant", "/prompts"],
  ["localPresenceNumber", "/local-presence"],
])("%s: saving without a change works, another organisation's is still 404 (CAL-248)", async (model, path) => {
  db.seed(model, { id: "own", organizationId: "org-a", name: "a" }, { id: "theirs", organizationId: "org-b", name: "b" });
  expect((await call(router, "PATCH", `${path}/own`, {})).status).toBe(200);
  expect(db.row(model, "own")).toMatchObject({ organizationId: "org-a", name: "a" });
  expect((await call(router, "PATCH", `${path}/theirs`, {})).status).toBe(404);
  expect(db.row(model, "theirs")).toEqual({ id: "theirs", organizationId: "org-b", name: "b" });
});

describe("local-presence numbers", () => {
  it.each(theirs)("POST refuses %s and saves nothing", async (id) => {
    const before = db.rows("localPresenceNumber");
    const res = await call(router, "POST", "/local-presence", number(id));
    expect(res).toEqual({ status: 404, body: { error: "not_found" } });
    expect(db.rows("localPresenceNumber")).toEqual(before);
  });

  it.each(theirs)("PATCH refuses %s and changes nothing", async (id) => {
    const before = db.rows("localPresenceNumber");
    const res = await call(router, "PATCH", "/local-presence/local-a", { vapiPhoneNumberId: id });
    expect(res).toEqual({ status: 404, body: { error: "not_found" } });
    expect(db.rows("localPresenceNumber")).toEqual(before);
  });

  it.each([" vapi-b-main ", "VAPI-B-MAIN"])("another spelling, %j, is refused too", async (id) => {
    expect((await call(router, "POST", "/local-presence", number(id))).status).toBe(404);
    expect((await call(router, "PATCH", "/local-presence/local-a", { vapiPhoneNumberId: id })).status).toBe(404);
  });

  it.each(["vapi-a-main", "vapi-unrecorded"])("POST still takes %s", async (id) => {
    expect((await call(router, "POST", "/local-presence", number(id))).status).toBe(201);
  });

  it("PATCH still takes the organisation's own number and a status change", async () => {
    const own = await call(router, "PATCH", "/local-presence/local-a", { vapiPhoneNumberId: "vapi-a-main" });
    expect(own.status).toBe(200);
    expect((await call(router, "PATCH", "/local-presence/local-a", { status: "PAUSED" })).status).toBe(200);
    expect(db.row("localPresenceNumber", "local-a")).toMatchObject({ vapiPhoneNumberId: "vapi-a-main", status: "PAUSED" });
  });
});

describe("the daily number check", () => {
  it("judges a number by its own organisation's calls, whoever else typed the same number", async () => {
    const { runReputationCheck } = await import("../services/numberReputation.js");
    db.reset();
    // A comes first and has 60 unanswered calls; B's calls are answered.
    for (const org of ["a", "b"]) {
      db.seed("localPresenceNumber", { id: `n-${org}`, organizationId: `org-${org}`, e164: "+14155550100", status: "ACTIVE" });
      db.seed("lead", { id: `lead-${org}`, organizationId: `org-${org}` });
      for (let i = 0; i < 60; i++) {
        db.seed("callLog", {
          id: `call-${org}-${i}`,
          leadId: `lead-${org}`,
          createdAt: new Date(),
          status: org === "a" ? "NO_ANSWER" : "COMPLETED",
          duration: org === "a" ? 0 : 60,
        });
      }
    }
    await runReputationCheck();
    expect(db.row("localPresenceNumber", "n-a")).toMatchObject({ status: "PAUSED" });
    expect(db.row("localPresenceNumber", "n-b")).toMatchObject({ status: "ACTIVE" });
  });
});

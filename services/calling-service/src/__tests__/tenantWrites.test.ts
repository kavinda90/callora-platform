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
  return { prisma: db.prisma, logger: { warn: () => {}, error: () => {} }, isOrgClosed: async () => false };
});
vi.mock("../middleware/requireAuth.js", () => ({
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

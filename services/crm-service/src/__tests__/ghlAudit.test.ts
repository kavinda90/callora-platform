/** CAL-278 — changes to the GoHighLevel connection leave a row, without field contents. */
import { beforeEach, expect, it, vi } from "vitest";
import { prisma } from "@callora/shared";
import router from "../routes/ghl.js";

vi.mock("@callora/shared", async () => ({
  ...(await vi.importActual<object>("@callora/shared")),
  prisma: (await vi.importActual<any>("../../../../tests/_helpers/fake-org-db")).fakeOrgDb(),
}));
vi.mock("../services/ghlSync.js", () => ({ ingestGhlContact: vi.fn(), bulkImportContacts: vi.fn(async () => ({ pages: 1 })), pushContactCustomFields: vi.fn() }));
vi.mock("../middleware/requireAuth.js", () => ({
  authenticate: (req: any, _res: unknown, next: () => void) => {
    req.user = { userId: "u", organizationId: "a", role: "ADMIN" };
    next();
  },
}));

type Row = Record<string, any>;
const db = prisma as unknown as { reset(): void; seed(m: string, ...r: Row[]): void; rows(m: string): Row[] };
const call = async (method: string, path: string, body?: unknown): Promise<{ status: number }> =>
  (await vi.importActual<any>("../../../../tests/_helpers/tenantDb")).call(router, method, path, body);
const actions = () => db.rows("auditLog").map((r) => [r.action, r.organizationId, r.actorId, r.metadata?.diff?.fields]);

beforeEach(() => {
  db.reset();
  db.seed("ghlConnection", { id: "g", organizationId: "a", fieldMapJson: {} }, { id: "gb", organizationId: "b", fieldMapJson: {} });
});

it("settings, field map, import and removal", async () => {
  expect((await call("PATCH", "/connection", { syncContactsIn: true, defaultCalendarId: "cal-secret" })).status).toBe(200);
  expect((await call("PUT", "/field-map", { contactFields: { x: "cal-secret" } })).status).toBe(200);
  expect((await call("POST", "/bulk-import", {})).status).toBe(200);
  expect((await call("DELETE", "/connection")).status).toBe(204);
  expect(actions()).toEqual([
    ["GHL_CONNECTION_UPDATE", "a", "u", ["syncContactsIn", "defaultCalendarId"]], ["GHL_FIELD_MAP_UPDATE", "a", "u", ["contactFields"]],
    ["GHL_CONTACTS_IMPORT", "a", "u", undefined], ["GHL_CONNECTION_DELETE", "a", "u", undefined],
  ]);
  expect(JSON.stringify(db.rows("auditLog"))).not.toContain("cal-secret");
  expect(db.rows("ghlConnection").map((g) => g.id)).toEqual(["gb"]);
});

it("nothing to remove: no row", async () => {
  await call("DELETE", "/connection");
  await call("DELETE", "/connection");
  expect(actions()).toHaveLength(1);
});

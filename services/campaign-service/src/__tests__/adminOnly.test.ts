/** CAL-269: only an admin switches sandbox mode, after which real calls start. */
import { beforeEach, expect, it, vi } from "vitest";
import type { AddressInfo } from "node:net";
import express, { type NextFunction, type Request, type Response } from "express";

const h = vi.hoisted(() => ({ role: "ADMIN", operator: {} as object }));
vi.mock("@callora/shared", async () => ({
  ...(await vi.importActual<object>("@callora/shared")),
  prisma: (await vi.importActual<any>("../../../../tests/_helpers/fake-org-db")).fakeOrgDb(),
}));
vi.mock("../middleware/requireAuth.js", async (original) => ({
  ...(await original<object>()),
  authenticate: (req: Request, _res: Response, next: NextFunction) => {
    (req as Request & { user: unknown }).user = { userId: "u", organizationId: "a", role: h.role, ...h.operator };
    next();
  },
}));

import { prisma } from "@callora/shared";
import router from "../routes/onboarding";
import settings from "../routes/settings";

type Row = Record<string, unknown>;
// Its own type would leave tsc's rootDir.
const db = prisma as unknown as { reset(): void; seed(model: string, row: Row): void; rows(model: string): Row[]; snapshot(): object; failOnce(model: string, op: string, error?: Error): void };
const app = express().use(express.json(), router).use("/settings", settings);

async function send(method: string, path: string, body?: object): Promise<number> {
  const server = app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  try {
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`;
    return (await fetch(url, { method, headers: { "content-type": "application/json" }, body: body && JSON.stringify(body) })).status;
  } finally {
    server.close();
  }
}

beforeEach(() => {
  db.reset();
  db.seed("organization", { id: "a", sandboxMode: true });
});
const change = async () => [await send("POST", "/sandbox", { enabled: false })];

it("an admin can", async () => {
  h.role = "ADMIN";
  expect(await change()).toEqual([200]);
  expect(db.rows("organization")[0].sandboxMode).toBe(false);
});

it.each(["MEMBER", "VIEWER"])("a %s can't", async (role) => {
  h.role = role;
  const before = db.snapshot();
  expect(await change()).toEqual([403]);
  expect(db.snapshot()).toEqual(before);
});

it.each([[{}, undefined], [{ impersonatedBy: "p" }, true]])("records who did it, and if it was an operator: %j", async (operator, byOperator) => {
  Object.assign(h, { role: "ADMIN", operator });
  await change();
  h.operator = {};
  const rows = db.rows("auditLog");
  expect(rows.map((r) => r.action)).toEqual(["SANDBOX_MODE_CHANGED"]);
  for (const row of rows) {
    expect(row).toMatchObject({ actorId: "u", organizationId: "a" });
    expect((row.metadata as Row | null | undefined)?.byOperator).toBe(byOperator);
    // Which operator: for us only, the customer's route doesn't return it (CAL-276).
    expect(row.target).toBe(byOperator && "operator:p");
    expect((row.metadata as Row).enabled).toBe(false);
    expect(JSON.stringify(row)).not.toContain("4155550100");
  }
});

it("an operator signed in as the customer can't remove people; the customer's admin can (CAL-259)", async () => {
  db.seed("user", { id: "u", organizationId: "a", role: "ADMIN" });
  db.seed("user", { id: "m", organizationId: "a", role: "MEMBER", tokenVersion: 0 });
  Object.assign(h, { role: "ADMIN", operator: { impersonatedBy: "p" } });
  const before = db.snapshot();
  expect(await send("DELETE", "/settings/team/m")).toBe(403);
  expect(db.snapshot()).toEqual(before);
  h.operator = {};
  expect(await send("DELETE", "/settings/team/m")).toBe(200);
  expect(db.rows("user").find((r) => r.id === "m")!.deletedAt).toBeTruthy();
});

it("without a record nothing changes (CAL-276)", async () => {
  h.role = "ADMIN";
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  const before = db.snapshot();
  db.failOnce("auditLog", "create");
  expect(await change()).toEqual([500]);
  expect(db.snapshot()).toEqual(before);
});

it("a role changed by an operator says so (CAL-276)", async () => {
  db.seed("user", { id: "u", organizationId: "a", role: "ADMIN" });
  db.seed("user", { id: "m", organizationId: "a", role: "MEMBER", tokenVersion: 0 });
  for (const [operator, role, target] of [[{}, "VIEWER", "m"], [{ impersonatedBy: "p" }, "ADMIN", "operator:p"]] as const) {
    Object.assign(h, { role: "ADMIN", operator });
    expect(await send("PATCH", "/settings/team/m/role", { role })).toBe(200);
    const row = db.rows("auditLog").at(-1)!;
    expect(row).toMatchObject({ action: "TEAM_ROLE_CHANGED", actorId: "u", entityId: "m", target });
    expect((row.metadata as Row).byOperator).toBe("impersonatedBy" in operator ? true : undefined);
  }
  h.operator = {};
});

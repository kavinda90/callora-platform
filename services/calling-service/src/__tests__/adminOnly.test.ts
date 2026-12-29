/** CAL-269: only an admin takes a number or an address off the do-not-contact lists. */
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
import router from "../routes/compliance";

type Row = Record<string, unknown>;
// Its own type would leave tsc's rootDir.
const db = prisma as unknown as { reset(): void; seed(model: string, row: Row): void; rows(model: string): Row[]; snapshot(): object; failOnce(model: string, op: string, error?: Error): void };
const app = express().use(express.json(), router);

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
  db.seed("dNCEntry", { id: "d", organizationId: "a", phoneHash: "h" });
  db.seed("emailSuppression", { id: "s", organizationId: "a", email: "x@example.test", reason: "MANUAL" });
});
const change = async () => [await send("DELETE", "/dnc/d"), await send("DELETE", "/suppressions/s")];

it("an admin can", async () => {
  h.role = "ADMIN";
  expect(await change()).toEqual([204, 204]);
  expect([...db.rows("dNCEntry"), ...db.rows("emailSuppression")]).toEqual([]);
});

it.each(["MEMBER", "VIEWER"])("a %s can't", async (role) => {
  h.role = role;
  const before = db.snapshot();
  expect(await change()).toEqual([403, 403]);
  expect(db.snapshot()).toEqual(before);
});

it.each([[{}, undefined], [{ impersonatedBy: "p" }, true]])("records who did it, and if it was an operator: %j", async (operator, byOperator) => {
  Object.assign(h, { role: "ADMIN", operator });
  await change();
  h.operator = {};
  const rows = db.rows("auditLog");
  expect(rows.map((r) => r.action)).toEqual(["DNC_REMOVED", "SUPPRESSION_REMOVED"]);
  for (const row of rows) {
    expect(row).toMatchObject({ actorId: "u", organizationId: "a" });
    expect((row.metadata as Row | null | undefined)?.byOperator).toBe(byOperator);
    // Which operator: for us only, the customer's route doesn't return it (CAL-276).
    expect(row.target).toBe(byOperator && "operator:p");
    expect(JSON.stringify(row)).not.toContain("4155550100");
  }
});

it("without a record nothing changes (CAL-276)", async () => {
  h.role = "ADMIN";
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  const before = db.snapshot();
  db.failOnce("auditLog", "create");
  db.failOnce("auditLog", "create");
  expect(await change()).toEqual([500, 500]);
  expect(db.snapshot()).toEqual(before);
});

it("two requests at once: the later one gets a 404 (CAL-276)", async () => {
  h.role = "ADMIN";
  const gone = Object.assign(new Error("gone"), { code: "P2025" });
  db.failOnce("dNCEntry", "delete", gone);
  db.failOnce("emailSuppression", "delete", gone);
  expect(await change()).toEqual([404, 404]);
  expect(db.rows("auditLog")).toEqual([]);
});

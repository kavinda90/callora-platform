/** CAL-135: only an admin changes what the assistant says, prompt variants included. */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AddressInfo } from "node:net";
import express, { type NextFunction, type Request, type Response } from "express";

const h = vi.hoisted(() => ({ role: "ADMIN" }));
vi.mock("@callora/shared", async () => ({
  ...(await vi.importActual<object>("@callora/shared")),
  prisma: (await vi.importActual<any>("../../../../tests/_helpers/fake-org-db")).fakeOrgDb(),
}));
vi.mock("../middleware/requireAuth.js", async (original) => ({
  ...(await original<object>()),
  authenticate: (req: Request, _res: Response, next: NextFunction) => {
    (req as Request & { user: unknown }).user = { userId: "u", organizationId: "a", role: h.role };
    next();
  },
}));

import { prisma } from "@callora/shared";
import router from "../routes/callConfig";

type Row = Record<string, unknown>;
// Its own type would leave tsc's rootDir.
const db = prisma as unknown as { reset(): void; seed(model: string, row: Row): void; rows(model: string): Row[]; snapshot(): object };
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

const VARIANT = { name: "B", body: "You are Sam from Acme, calling about lunch.", status: "ACTIVE" };
beforeEach(() => {
  db.reset();
  db.seed("promptVariant", { id: "v", organizationId: "a", name: "A", body: "old", status: "ACTIVE" });
});
const changes = async () => [
  await send("PATCH", "/prompts/v", { body: VARIANT.body }),
  await send("POST", "/prompts", VARIANT),
  await send("DELETE", "/prompts/v"),
];

describe("prompt variants", () => {
  it("an admin changes, adds and deletes one", async () => {
    h.role = "ADMIN";
    expect(await changes()).toEqual([200, 201, 204]);
    expect(db.rows("promptVariant").map((r) => r.name)).toEqual(["B"]);
  });

  it.each(["MEMBER", "VIEWER"])("a %s only reads them", async (role) => {
    h.role = role;
    const before = db.snapshot();
    expect(await changes()).toEqual([403, 403, 403]);
    expect(db.snapshot()).toEqual(before);
    expect(await send("GET", "/prompts")).toBe(200);
  });
});

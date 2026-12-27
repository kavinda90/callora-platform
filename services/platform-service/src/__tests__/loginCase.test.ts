/** CAL-160 — the admin login finds the account however the address is typed. */
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import bcrypt from "bcryptjs";
import express from "express";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { prisma } from "@callora/shared";

vi.hoisted(() => {
  process.env.PLATFORM_JWT_SECRET = "platform-test-secret-platform-test-secret";
});
vi.mock("@callora/shared", async () => ({
  LoginGuard: (await vi.importActual<any>("../../../../shared/src/auth/loginGuard.ts")).LoginGuard,
  prisma: (await vi.importActual<any>("../../../../tests/_helpers/fake-org-db")).fakeOrgDb(),
}));

const db = prisma as unknown as { reset(): void; seed(model: string, ...rows: Record<string, unknown>[]): void };
let server: Server;
beforeAll(async () => {
  const { default: auth } = await import("../routes/platform-auth.js");
  const app = express();
  app.set("trust proxy", 1);
  app.use(express.json());
  app.use(auth);
  await new Promise<void>((ok) => (server = app.listen(0, "127.0.0.1", ok)));
});
afterAll(() => new Promise((ok) => server.close(ok)));
beforeEach(() => {
  db.reset();
  db.seed("platformUser", { id: "new", email: "ops@callora.test", passwordHash: bcrypt.hashSync("new-pass", 4) });
  db.seed("platformUser", { id: "old", email: "Old@Callora.test", passwordHash: bcrypt.hashSync("old-pass", 4) });
});

it.each([
  ["ops@callora.test", "new-pass", 200],
  ["Ops@Callora.TEST", "new-pass", 200],
  ["Ops@Callora.TEST", "old-pass", 401],
  ["Old@Callora.test", "old-pass", 200],
  ["nobody@callora.test", "new-pass", 401],
])("%s with %s: %i", async (email, password, status) => {
  const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email, password }),
  });
  expect(res.status).toBe(status);
});

it("wrong passwords are limited per account, and an address that signed in before keeps its own allowance (CAL-154)", async () => {
  const login = (password: string, ip: string) =>
    fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/login`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-for": ip },
      body: JSON.stringify({ email: "ops@callora.test", password }),
    }).then((r) => r.status);
  expect(await login("new-pass", "203.0.113.1")).toBe(200);
  const tries = await Promise.all(Array.from({ length: 25 }, (_, i) => login("wrong", `198.51.100.${i}`)));
  expect(tries.filter((s) => s === 401).length).toBeLessThanOrEqual(20);
  expect(await login("new-pass", "198.51.100.200")).toBe(429);
  expect(await login("new-pass", "203.0.113.1")).toBe(200);
});

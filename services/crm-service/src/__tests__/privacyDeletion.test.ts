/**
 * CAL-070 — who gets into the privacy routes, and that nothing is erased unless
 * billing confirms the cancellation. Real router, middleware and session check;
 * the database is faked. The full deletion is checked on a real Postgres.
 */
import { describe, it, expect, vi, beforeAll, beforeEach, afterAll } from "vitest";
import express from "express";
import jwt from "jsonwebtoken";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";

const h = vi.hoisted(() => {
  process.env.NEXTAUTH_SECRET = "test-nextauth-secret-0123456789abcdef";
  const state = { role: "ADMIN", status: "ACTIVE", marked: null as Date | null };
  const transaction = vi.fn(async () => undefined);
  const prisma = {
    user: {
      findUnique: async () => ({
        tokenVersion: 0,
        organizationId: "org-a",
        role: state.role,
        emailVerified: true,
        organization: { status: state.status, gdprDeletedAt: state.marked },
      }),
    },
    organization: { findUnique: async () => ({ name: "Acme", status: state.status, gdprDeletedAt: state.marked }) },
  };
  return { state, transaction, prisma };
});

vi.mock("@callora/shared", async () => ({
  checkTenantSession: (await vi.importActual<typeof import("@callora/shared")>("@callora/shared"))
    .checkTenantSession,
  prisma: h.prisma,
  rawPrisma: { $transaction: h.transaction },
}));

import router from "../routes/privacy.js";

const realFetch = globalThis.fetch;
const billing = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();
let server: Server;
let base = "";

beforeAll(async () => {
  vi.stubGlobal("fetch", billing);
  const app = express();
  app.use(express.json());
  app.use("/api/privacy", router);
  server = app.listen(0, "127.0.0.1");
  await new Promise<void>((r) => server.once("listening", () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/privacy`;
});
afterAll(() => {
  server.close();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
beforeEach(() => {
  Object.assign(h.state, { role: "ADMIN", status: "ACTIVE", marked: null });
  h.transaction.mockClear();
  billing.mockReset();
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

async function send(method: "GET" | "DELETE", path: string, claims: Record<string, unknown> = {}) {
  const token = jwt.sign(
    { userId: "user-a", organizationId: "org-a", role: h.state.role, tokenVersion: 0, ...claims },
    process.env.NEXTAUTH_SECRET!
  );
  const res = await realFetch(`${base}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: method === "DELETE" ? JSON.stringify({ confirmation: "DELETE_MY_ORG" }) : undefined,
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

describe("privacy routes: who gets in", () => {
  it.each(["ACTIVE", "CANCELED", "SUSPENDED", "PAST_DUE"])(
    "lets an ADMIN of a marked %s organisation in",
    async (status) => {
      Object.assign(h.state, { status, marked: new Date(0) });
      expect(await send("GET", "/status")).toEqual({
        status: 200,
        body: { name: "Acme", status, deletionRequestedAt: new Date(0).toISOString() },
      });
    }
  );

  it.each(["MEMBER", "VIEWER"])("refuses a %s of a marked organisation with 402", async (role) => {
    Object.assign(h.state, { role, marked: new Date() });
    expect((await send("DELETE", "/delete")).status).toBe(402);
    expect(h.transaction).not.toHaveBeenCalled();
  });

  it.each(["CANCELED", "SUSPENDED", "PAST_DUE"])(
    "lets an ADMIN of a blocked organisation in (%s, D-033), and nobody else",
    async (status) => {
      h.state.status = status;
      expect(await send("GET", "/status")).toEqual({ status: 200, body: { name: "Acme", status, deletionRequestedAt: null } });
      for (const role of ["MEMBER", "VIEWER"]) {
        h.state.role = role;
        for (const [method, path] of [["GET", "/status"], ["GET", "/export"], ["DELETE", "/delete"]] as const) {
          expect((await send(method, path)).status).toBe(402);
        }
      }
      expect(h.transaction).not.toHaveBeenCalled();
    }
  );

  it("refuses a member of an unmarked organisation with 403", async () => {
    h.state.role = "MEMBER";
    expect((await send("DELETE", "/delete")).status).toBe(403);
    expect(h.transaction).not.toHaveBeenCalled();
  });
});

describe("DELETE /delete with a platform impersonation token", () => {
  it.each([null, new Date()])("is 403 and changes nothing (marked: %s)", async (marked) => {
    h.state.marked = marked;

    const res = await send("DELETE", "/delete", { impersonatedBy: "platform-1" });

    expect(res.status).toBe(403);
    expect(res.body.error).toBe("IMPERSONATION_NOT_ALLOWED");
    expect(h.transaction).not.toHaveBeenCalled();
    expect(billing).not.toHaveBeenCalled();
  });
});

describe("DELETE /delete when billing does not confirm", () => {
  it.each<[string, () => Promise<Response>]>([
    ["cannot be reached", () => Promise.reject(new TypeError("fetch failed"))],
    ["answers 502", async () => new Response("SECRET-TEXT", { status: 502 })],
    ["answers 409", async () => new Response("{}", { status: 409 })],
    ["answers 200 without a confirmation", async () => new Response("{}", { status: 200 })],
  ])("billing %s: 502, and the erase never starts", async (_label, answer) => {
    billing.mockImplementation(answer);

    const res = await send("DELETE", "/delete");

    expect(res.status).toBe(502);
    expect(res.body.error).toBe("STRIPE_CANCEL_FAILED");
    expect(JSON.stringify(res.body)).not.toContain("SECRET-TEXT");
    // Mark and stop only.
    expect(h.transaction).toHaveBeenCalledTimes(1);
    expect(billing.mock.calls[0][1]?.body).toBe(JSON.stringify({ orgId: "org-a" }));
  });
});

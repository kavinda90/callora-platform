/**
 * CAL-061 criterion 8 — `/api/v1` accepts a `cal_` API key or a tenant JWT.
 * The key path gains no user lookup; the JWT path obeys revocation and a
 * refused token is never metered.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import express from "express";
import jwt from "jsonwebtoken";
import type { AddressInfo } from "node:net";

const h = vi.hoisted(() => {
  process.env.DNC_HASH_PEPPER = "test-pepper";
  const user = { id: "user-a", organizationId: "org-a", role: "ADMIN", tokenVersion: 0, emailVerified: true };
  const state = { user: { ...user }, orgStatus: "ACTIVE", lookupError: null as Error | null, creator: { role: "ADMIN" } as { role: string } | null, scopes: ["read"], revokedAt: null as Date | null };
  const userFindUnique = vi.fn(async ({ where }: { where: { id: string } }) => {
    if (state.lookupError) throw state.lookupError;
    return where.id === state.user.id ? { ...state.user, organization: { status: state.orgStatus } } : null;
  });
  const prisma = {
    user: { findUnique: userFindUnique },
    publicApiKey: {
      findUnique: vi.fn(async () => ({
        id: "key-1",
        organizationId: "org-a",
        createdById: "user-a",
        revokedAt: state.revokedAt,
        scopes: state.scopes,
        organization: { id: "org-a", status: "ACTIVE" },
        createdBy: state.creator,
      })),
      update: vi.fn(async () => ({})),
    },
    contact: { findMany: vi.fn(async () => [{ id: "c-1" }]) },
  };
  const meterAndCharge = vi.fn(async () => undefined);
  return { user, state, prisma, meterAndCharge };
});

vi.mock("@callora/shared", async () => {
  const stub = await vi.importActual<object>("@callora/shared");
  return {
    ...stub,
    prisma: h.prisma,
    meterAndCharge: h.meterAndCharge,
    QuotaExceededError: class extends Error {},
  };
});

import router from "../routes/publicV1.js";

const SECRET = "test-nextauth-secret-0123456789abcdef";
const app = express();
app.use("/api/v1", router);

async function get(token: string): Promise<{ status: number; body: unknown }> {
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((r) => server.once("listening", () => r()));
  const { port } = server.address() as AddressInfo;
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/v1/contacts`, {
      headers: { authorization: `Bearer ${token}` },
    });
    return { status: res.status, body: await res.json() };
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
}

function sign(claims: Record<string, unknown> = {}): string {
  return jwt.sign(
    { userId: "user-a", organizationId: "org-a", email: "a@acme.test", role: "ADMIN", tokenVersion: 0, ...claims },
    SECRET,
    { expiresIn: 600 }
  );
}

const OK = { items: [{ id: "c-1" }], nextCursor: null };

beforeEach(() => {
  process.env.NEXTAUTH_SECRET = SECRET;
  h.state.user = { ...h.user };
  h.state.orgStatus = "ACTIVE";
  h.state.lookupError = null;
  h.state.creator = { role: "ADMIN" };
  h.state.scopes = ["read"];
  h.state.revokedAt = null;
  vi.clearAllMocks();
});
afterEach(() => vi.restoreAllMocks());

describe("/api/v1 with a cal_ API key", () => {
  it.each([
    ["is still an admin", () => undefined],
    ["no longer exists", () => void (h.state.creator = null)],
  ])("works, metered once and with no user lookup, when its creator %s", async (_label, change) => {
    change();

    const res = await get("cal_abc123");

    expect(res).toEqual({ status: 200, body: OK });
    expect(h.prisma.user.findUnique).not.toHaveBeenCalled();
    expect(h.meterAndCharge).toHaveBeenCalledTimes(1);
    expect(h.meterAndCharge).toHaveBeenCalledWith("org-a", "API_CALL", 1);
  });

  it.each(["MEMBER", "VIEWER"])("is refused and not metered when its creator is now a %s (CAL-077)", async (role) => {
    h.state.creator = { role };

    expect(await get("cal_abc123")).toEqual({ status: 401, body: { error: "invalid_api_key" } });
    expect(h.prisma.contact.findMany).not.toHaveBeenCalled();
    expect(h.meterAndCharge).not.toHaveBeenCalled();
  });
});

describe("/api/v1 with a cal_ API key that may not read (CAL-267)", () => {
  it.each([[["webhook"]], [["write"]], [[]]])("refuses scopes %j, not metered", async (scopes) => {
    h.state.scopes = scopes;

    expect(await get("cal_abc123")).toMatchObject({ status: 403, body: { error: "missing_scope" } });
    expect(h.prisma.contact.findMany).not.toHaveBeenCalled();
    expect(h.meterAndCharge).not.toHaveBeenCalled();
  });

  it("refuses a revoked key", async () => {
    h.state.revokedAt = new Date();

    expect(await get("cal_abc123")).toEqual({ status: 401, body: { error: "invalid_api_key" } });
    expect(h.prisma.contact.findMany).not.toHaveBeenCalled();
  });
});

describe("/api/v1 with a tenant JWT", () => {
  it("serves a current token and meters it once", async () => {
    const res = await get(sign());

    expect(res).toEqual({ status: 200, body: OK });
    expect(h.meterAndCharge).toHaveBeenCalledTimes(1);
    expect(h.meterAndCharge).toHaveBeenCalledWith("org-a", "API_CALL", 1);
    expect(h.prisma.publicApiKey.findUnique).not.toHaveBeenCalled();
  });

  it.each([
    ["an older tokenVersion", { tokenVersion: -1 }],
    ["another organisation", { organizationId: "org-b" }],
    ["a role that is not the user's", { role: "MEMBER" }],
    ["an unknown userId", { userId: "nobody" }],
    ["no userId", { userId: undefined }],
    ["no tokenVersion", { tokenVersion: undefined }],
    ["a non-numeric tokenVersion", { tokenVersion: "0" }],
  ])("refuses %s without metering it", async (_label, claims) => {
    expect((await get(sign())).status).toBe(200);
    vi.clearAllMocks();

    const res = await get(sign(claims));

    expect(res.status).toBe(401);
    expect(h.meterAndCharge).not.toHaveBeenCalled();
    expect(h.prisma.contact.findMany).not.toHaveBeenCalled();
  });

  it("answers 503 without metering when the user lookup fails", async () => {
    expect((await get(sign())).status).toBe(200);
    vi.clearAllMocks();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    h.state.lookupError = new Error("MARKER-db");

    const res = await get(sign());

    expect(res).toEqual({ status: 503, body: { error: "Service temporarily unavailable" } });
    expect(h.meterAndCharge).not.toHaveBeenCalled();
    expect(h.prisma.contact.findMany).not.toHaveBeenCalled();
  });

  it.each(["SUSPENDED", "CANCELED", "PAST_DUE"])("answers 402 without metering for a %s organisation", async (status) => {
    h.state.orgStatus = status;

    const res = await get(sign());

    expect(res.status).toBe(402);
    expect(h.meterAndCharge).not.toHaveBeenCalled();
  });
});

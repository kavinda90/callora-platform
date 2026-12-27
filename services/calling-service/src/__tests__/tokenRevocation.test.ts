/**
 * CAL-061 — revoked logins in calling-service: the demo call (a real dial),
 * through the real router and middleware. Only Prisma and Vapi are mocked;
 * the session check is the real one from shared.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import express from "express";
import jwt from "jsonwebtoken";
import type { AddressInfo } from "node:net";

const h = vi.hoisted(() => {
  const calls: { op: string; args: unknown }[] = [];
  const state = {
    user: { id: "user-a", organizationId: "org-a", role: "ADMIN", tokenVersion: 0, emailVerified: true },
    orgStatus: "ACTIVE",
    lookupError: null as Error | null,
    rows: {} as Record<string, unknown>,
  };
  /** Records every "model.method" call and answers from `state.rows`. */
  const prisma = new Proxy({}, {
    get: (_t, model) =>
      new Proxy({}, {
        get: (_m, method) => async (args: { where?: { id?: string } }) => {
          const op = `${String(model)}.${String(method)}`;
          calls.push({ op, args });
          if (op !== "user.findUnique") return state.rows[op] ?? null;
          if (state.lookupError) throw state.lookupError;
          if (args.where?.id !== state.user.id) return null;
          return { ...state.user, organization: { status: state.orgStatus } };
        },
      }),
  });
  /** Queue jobs, vendor calls and metering: none may happen for a refused request. */
  const effects = {
    meterAndCharge: vi.fn(async () => undefined),
    recordUsage: vi.fn(async () => undefined),
    assertWithinQuota: vi.fn(async () => undefined),
    placeCall: vi.fn(async () => ({ vapiCallId: "vapi-1", callLogId: "log-1" })),
  };
  return { calls, state, prisma, effects };
});

vi.mock("@callora/shared", async () => {
  const stub = await vi.importActual<Pick<typeof import("@callora/shared"), "checkTenantSession">>("@callora/shared");
  return {
    ...(await (await import("./helpers/realPhone")).realPhone()),
    prisma: h.prisma,
    checkTenantSession: stub.checkTenantSession,
    meterAndCharge: h.effects.meterAndCharge,
    recordUsage: h.effects.recordUsage,
    assertWithinQuota: h.effects.assertWithinQuota,
    isOrgClosed: async () => false,
    QuotaError: class extends Error {},
    QuotaExceededError: class extends Error {},
  };
});

vi.mock("../services/vapi.js", () => ({
  VapiService: class {
    placeCall = h.effects.placeCall;
  },
}));
vi.mock("../services/vapiClient.js", () => ({ VapiCallError: class extends Error {} }));
vi.mock("../lib/queue.js", () => ({ callQueue: { add: vi.fn() } }));

import router from "../routes/demo.js";

const SECRET = "test-nextauth-secret-0123456789abcdef";
const METHOD = "POST";
const PATH = "/api/demo/call";
const BODY: unknown = { phone: "+14155550123", name: "Demo" };
const OK_STATUS = 202;
const RESULT_PATH = "/api/demo/call/lead-1";

const app = express();
app.use(express.json());
app.use("/api/demo", router);

const realFetch = globalThis.fetch;

async function send(token: string, method = METHOD, path = PATH): Promise<{ status: number; body: unknown }> {
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((r) => server.once("listening", () => r()));
  const { port } = server.address() as AddressInfo;
  try {
    const res = await realFetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: method === "GET" ? undefined : JSON.stringify(BODY),
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
}

function sign(claims: Record<string, unknown> = {}): string {
  return jwt.sign(
    {
      userId: "user-a",
      organizationId: "org-a",
      email: "a@acme.test",
      role: "ADMIN",
      tokenVersion: h.state.user.tokenVersion,
      ...claims,
    },
    SECRET,
    { expiresIn: 600 }
  );
}

const ops = () => h.calls.map((c) => c.op);
function clear(): void {
  h.calls.length = 0;
  for (const spy of Object.values(h.effects)) spy.mockClear();
}
function expectNoEffects(): void {
  for (const [name, spy] of Object.entries(h.effects)) expect(spy, name).not.toHaveBeenCalled();
}

/** The control for every refusal: a current token gets the normal response. */
async function expectNormalResponse(token = sign()): Promise<void> {
  clear();
  const res = await send(token);
  expect(res.status).toBe(OK_STATUS);
  expect(res.body).toEqual({ id: "lead-1" });
  expect(ops()).toEqual(["user.findUnique", "contactAttempt.findMany", "organization.findUnique", "campaign.findFirst", "lead.create"]);
  expect(h.effects.placeCall).toHaveBeenCalledTimes(1);
}

beforeEach(() => {
  process.env.NEXTAUTH_SECRET = SECRET;
  h.state.user = { id: "user-a", organizationId: "org-a", role: "ADMIN", tokenVersion: 0, emailVerified: true };
  h.state.orgStatus = "ACTIVE";
  h.state.lookupError = null;
  h.state.rows = {
    "organization.findUnique": { id: "org-a" },
    "campaign.findFirst": { id: "demo-campaign" },
    "lead.create": { id: "lead-1" },
    "contactAttempt.findMany": [],
  };
  clear();
});
afterEach(() => vi.restoreAllMocks());

describe("calling-service: POST /api/demo/call", () => {
  it("answers a current token as before", async () => {
    await expectNormalResponse();
  });

  // The user's stored tokenVersion is 2 unless `stored` says otherwise.
  it.each<{ label: string; claims: Record<string, unknown>; queried: boolean; stored?: number }>([
    { label: "an older tokenVersion", claims: { tokenVersion: 1 }, queried: true },
    { label: "a newer tokenVersion", claims: { tokenVersion: 3 }, queried: true },
    { label: "a role that is not the user's", claims: { role: "MEMBER" }, queried: true },
    { label: "an unknown userId", claims: { userId: "nobody" }, queried: true },
    { label: "no userId", claims: { userId: undefined }, queried: false },
    // Stored version 0, so "missing means 0" would be accepted.
    { label: "no tokenVersion", claims: { tokenVersion: undefined }, queried: false, stored: 0 },
    { label: "a non-numeric tokenVersion", claims: { tokenVersion: "0" }, queried: false, stored: 0 },
  ])("refuses $label with 401 and does nothing else", async ({ claims, queried, stored = 2 }) => {
    h.state.user.tokenVersion = stored;
    await expectNormalResponse();
    clear();

    const res = await send(sign(claims));

    expect(res).toEqual({ status: 401, body: { error: "Unauthorized: Token revoked" } });
    expect(await send(sign(claims), "GET", RESULT_PATH)).toEqual(res);
    expect(ops()).toEqual(queried ? ["user.findUnique", "user.findUnique"] : []);
    expectNoEffects();
  });

  it("refuses org A's user naming org B, without querying org B", async () => {
    await expectNormalResponse();
    clear();

    const res = await send(sign({ organizationId: "org-b" }));

    expect(res.status).toBe(401);
    expect((await send(sign({ organizationId: "org-b" }), "GET", RESULT_PATH)).status).toBe(401);
    expect(ops()).toEqual(["user.findUnique", "user.findUnique"]);
    expect(JSON.stringify(h.calls)).not.toContain("org-b");
    expectNoEffects();
  });

  it("answers 503 with a generic message when the user lookup fails", async () => {
    await expectNormalResponse();
    clear();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    h.state.lookupError = new Error("MARKER-db connection pool timeout");

    const res = await send(sign());

    expect(res).toEqual({ status: 503, body: { error: "Service temporarily unavailable" } });
    expect(await send(sign(), "GET", RESULT_PATH)).toEqual(res);
    expect(ops()).toEqual(["user.findUnique", "user.findUnique"]);
    expectNoEffects();
  });

  it("refuses the same token on the next request once the version is bumped", async () => {
    const token = sign();
    await expectNormalResponse(token);
    clear();

    h.state.user.tokenVersion += 1;

    expect((await send(token)).status).toBe(401);
    expect((await send(token, "GET", RESULT_PATH)).status).toBe(401);
    expect(ops()).toEqual(["user.findUnique", "user.findUnique"]);
    expectNoEffects();
  });

  it.each([
    ["SUSPENDED", "Organization access blocked"],
    ["CANCELED", "Organization access blocked"],
    ["PAST_DUE", "Payment required"],
  ])("keeps the 402 for a %s organisation", async (status, error) => {
    await expectNormalResponse();
    clear();
    h.state.orgStatus = status;

    const res = await send(sign());

    const refused = { status: 402, body: { error, status, explanation: "Organization access blocked." } };
    expect(res).toEqual(refused);
    expect(await send(sign(), "GET", RESULT_PATH)).toEqual(refused);
    expect(ops()).toEqual(["user.findUnique", "user.findUnique"]);
    expectNoEffects();
  });

  it.each(["TRIAL", "ACTIVE"])("admits a %s organisation", async (status) => {
    h.state.orgStatus = status;
    await expectNormalResponse();
  });
});

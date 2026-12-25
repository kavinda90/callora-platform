/**
 * CAL-061 — revoked logins in billing-service: the Stripe portal (ADMIN),
 * through the real router and middleware. Only Prisma and Stripe are mocked;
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
    createPortalSession: vi.fn(async () => ({ url: "https://stripe.test/portal" })),
  };
  return { calls, state, prisma, effects };
});

vi.mock("@callora/shared", async () => {
  const stub = await vi.importActual<Pick<typeof import("@callora/shared"), "checkTenantSession">>("@callora/shared");
  return {
    prisma: h.prisma,
    checkTenantSession: stub.checkTenantSession,
    meterAndCharge: h.effects.meterAndCharge,
    recordUsage: h.effects.recordUsage,
    assertWithinQuota: h.effects.assertWithinQuota,
    QuotaError: class extends Error {},
    QuotaExceededError: class extends Error {},
  };
});

vi.mock("../services/stripe.js", () => ({
  createPortalSession: h.effects.createPortalSession,
  createCheckoutSession: vi.fn(),
  verifyWebhook: vi.fn(),
  ensureMeteredItems: vi.fn(),
  ensureStripe: vi.fn(),
  clearMeterItemCacheForOrg: vi.fn(),
}));

import router from "../routes/billing.js";

const SECRET = "test-nextauth-secret-0123456789abcdef";
const METHOD = "POST";
const PATH = "/api/billing/portal";
const BODY: unknown = {};
const OK_STATUS = 200;

const app = express();
app.use(express.json());
app.use("/api/billing", router);

const realFetch = globalThis.fetch;

async function send(
  token: string,
  method = METHOD,
  path = PATH
): Promise<{ status: number; body: unknown }> {
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((r) => server.once("listening", () => r()));
  const { port } = server.address() as AddressInfo;
  try {
    const res = await realFetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: method === "GET" || BODY === undefined ? undefined : JSON.stringify(BODY),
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
  expect(res.body).toEqual({ url: "https://stripe.test/portal" });
  expect(ops()).toEqual(["user.findUnique", ...["subscription.findUnique"]]);
  expect(h.effects.createPortalSession).toHaveBeenCalledTimes(1);
}

beforeEach(() => {
  process.env.NEXTAUTH_SECRET = SECRET;
  h.state.user = { id: "user-a", organizationId: "org-a", role: "ADMIN", tokenVersion: 0, emailVerified: true };
  h.state.orgStatus = "ACTIVE";
  h.state.lookupError = null;
  h.state.rows = { "subscription.findUnique": { stripeCustomerId: "cus_a" } };
  clear();
});
afterEach(() => vi.restoreAllMocks());

describe("billing-service: POST /api/billing/portal", () => {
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
    expect(ops()).toEqual(queried ? ["user.findUnique"] : []);
    expectNoEffects();
  });

  it("refuses org A's user naming org B, without querying org B", async () => {
    await expectNormalResponse();
    clear();

    const res = await send(sign({ organizationId: "org-b" }));

    expect(res.status).toBe(401);
    expect(ops()).toEqual(["user.findUnique"]);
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
    expect(ops()).toEqual(["user.findUnique"]);
    expectNoEffects();
  });

  it("refuses the same token on the next request once the version is bumped", async () => {
    const token = sign();
    await expectNormalResponse(token);
    clear();

    h.state.user.tokenVersion += 1;

    expect((await send(token)).status).toBe(401);
    expect(ops()).toEqual(["user.findUnique"]);
    expectNoEffects();
  });

  it.each([
    ["SUSPENDED", "Organization access blocked"],
    ["CANCELED", "Organization access blocked"],
  ])("keeps the 402 for a %s organisation", async (status, error) => {
    await expectNormalResponse();
    clear();
    h.state.orgStatus = status;

    const res = await send(sign());

    expect(res).toEqual({ status: 402, body: { error, status } });
    expect(ops()).toEqual(["user.findUnique"]);
    expectNoEffects();
  });

  // The portal admits an overdue ADMIN (CAL-071), so this one is shown on /credits.
  it("keeps the 402 for a PAST_DUE organisation on a route that is not for paying", async () => {
    await expectNormalResponse();
    clear();
    h.state.orgStatus = "PAST_DUE";

    const res = await send(sign(), "GET", "/api/billing/credits");

    expect(res).toEqual({ status: 402, body: { error: "Payment required", status: "PAST_DUE" } });
    expect(ops()).toEqual(["user.findUnique"]);
    expectNoEffects();
  });

  it.each(["TRIAL", "ACTIVE"])("admits a %s organisation", async (status) => {
    h.state.orgStatus = status;
    await expectNormalResponse();
  });
});

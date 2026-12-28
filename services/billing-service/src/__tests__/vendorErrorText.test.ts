// CAL-092: Stripe's error text can hold part of the platform key or customer data.
// It leaves stripe.ts in no thrown error, so it can reach no log, Sentry, response
// or failed job; type, status and code are logged.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import jwt from "jsonwebtoken";
import type { AddressInfo } from "node:net";
import { inspect } from "node:util";

const MARKER = "KEYMARKER-123";

const h = vi.hoisted(() => {
  process.env.NEXTAUTH_SECRET = "test-nextauth-secret-0123456789abcdef";
  return { fail: vi.fn(), lines: [] as unknown[], sentry: [] as unknown[], writes: [] as unknown[] };
});

// What the crash guard logs, and what reaches the Sentry error handler.
vi.mock("../../../../shared/src/observability/logger", () => {
  const log = (...a: unknown[]) => void h.lines.push(a);
  const logger = { info: log, warn: log, error: log, debug: log };
  return { logger, withRequestId: () => logger };
});
vi.mock("../../../../shared/src/observability/sentry", () => ({
  initSentry: async () => undefined,
  captureError: () => undefined,
  sentryRequestHandler: (_q: unknown, _s: unknown, next: () => void) => next(),
  sentryErrorHandler: (err: unknown, _q: unknown, _s: unknown, next: (e: unknown) => void) => {
    h.sentry.push(err);
    next(err);
  },
}));
vi.mock("@callora/shared", async () => {
  const log = (...a: unknown[]) => void h.lines.push(a);
  const write = async (args: unknown) => void h.writes.push(args);
  return {
    ...(await vi.importActual<object>("@callora/shared")),
    logger: { info: log, warn: log, error: log, debug: log },
    prisma: {
      user: {
        findUnique: async () => ({
          tokenVersion: 0,
          organizationId: "org-a",
          role: "ADMIN",
          emailVerified: true,
          organization: { status: "ACTIVE" },
        }),
      },
      organization: { findUnique: async () => ({ status: "ACTIVE", subscription: null }) },
      plan: { findUnique: async () => ({ tier: "STARTER", stripePriceId: "price_1" }) },
      subscription: {
        findUnique: async () => ({ stripeCustomerId: "cus_1", stripeSubscriptionId: "sub_1" }),
        update: write,
      },
      tenantProvisioning: { findUnique: async () => ({ stripeCustomerId: "cus_1" }) },
      auditLog: { create: write },
    },
  };
});
vi.mock("../config.js", () => ({ getServiceSecret: async () => "key-1" }));
vi.mock("stripe", () => ({
  default: class {
    checkout = { sessions: { create: h.fail, list: h.fail } };
    customers = { create: h.fail };
    billingPortal = { sessions: { create: h.fail } };
    subscriptions = { retrieve: h.fail };
    subscriptionItems = { createUsageRecord: h.fail };
  },
}));

import { createApp } from "../app.js";
import {
  createCheckoutSession,
  createCustomer,
  createPortalSession,
  reportUsage,
  setMeterItemCache,
  clearMeterItemCacheForOrg,
} from "../services/stripe.js";

const url = `https://api.stripe.test/v1?key=${MARKER}`;
const stripeError = () =>
  Object.assign(new Error(`Invalid API Key provided: ${MARKER}`), {
    cause: new Error(`cause ${MARKER}`),
    type: "StripeAuthenticationError",
    code: "api_key_expired",
    statusCode: 401,
    requestId: "req_1",
    raw: { message: MARKER },
    headers: { authorization: MARKER },
    config: { url },
  });

const text = (value: unknown) => inspect(value, { depth: 12, showHidden: true });
const checkoutArgs = {
  stripePriceId: "price_1",
  organizationId: "org-a",
  stripeCustomerId: "cus_1",
  successUrl: "https://x/s",
  cancelUrl: "https://x/c",
};

let base = "";
let close: () => void;
beforeAll(async () => {
  const server = createApp().listen(0, "127.0.0.1");
  await new Promise((ok) => server.once("listening", ok));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  close = () => {
    server.closeAllConnections();
    server.close();
  };
});
afterAll(() => close());

beforeEach(() => {
  vi.stubEnv("STRIPE_METER_CALL_MINUTES", "price_minutes");
  h.lines.length = 0;
  h.sentry.length = 0;
  h.writes.length = 0;
  h.fail.mockReset().mockRejectedValue(stripeError());
  clearMeterItemCacheForOrg("org-a");
  for (const m of ["log", "warn", "error"] as const) {
    vi.spyOn(console, m).mockImplementation((...a) => void h.lines.push(a));
  }
});

function expectSafe(err: unknown, reason: string) {
  expect(err).toMatchObject({
    message: `${reason} (StripeAuthenticationError, api_key_expired, 401)`,
    type: "StripeAuthenticationError",
    code: "api_key_expired",
    statusCode: 401,
    requestId: "req_1",
  });
  expect(err).not.toHaveProperty("cause");
  expect(text(h.lines)).toContain("statusCode: 401");
  expect(text(h.lines)).toContain("api_key_expired");
  expect(text([err, h.lines, h.writes])).not.toContain(MARKER);
}

describe("a failed Stripe request", () => {
  it.each([
    ["checkout", () => createCheckoutSession(checkoutArgs), "Stripe checkout failed"],
    ["customer", () => createCustomer("org-a", "a@acme.test"), "Stripe customer failed"],
    ["portal", () => createPortalSession("cus_1", "https://x"), "Stripe portal failed"],
  ])("throws no Stripe text: %s", async (_name, run, reason) => {
    const err = await (run as () => Promise<unknown>)().then(
      () => null,
      (e: unknown) => e,
    );
    expect(h.fail).toHaveBeenCalled();
    expectSafe(err, reason);
  });

  it("a failed metered item lookup is answered, with a fixed reason (CAL-116)", async () => {
    const result = await reportUsage("org-a", "call_minutes", 1, "h1");
    expect(h.fail).toHaveBeenCalled();
    expect(result).toEqual({ ok: false, reason: "stripe lookup failed" });
    expect(text(h.lines)).toContain("statusCode: 401");
    expect(text([h.lines, result])).not.toContain(MARKER);
  });

  it("a failed usage record is still answered, with a fixed reason", async () => {
    setMeterItemCache("org-a", "call_minutes", "si_1");
    const result = await reportUsage("org-a", "call_minutes", 1, "h1");
    expect(result).toEqual({ ok: false, reason: "stripe error" });
    expect(text([h.lines, result])).not.toContain(MARKER);
  });

  it.each([
    ["/api/billing/checkout", { planTier: "STARTER" }],
    ["/api/billing/portal", {}],
  ])("%s answers 500 and gives Sentry no Stripe text", async (path, body) => {
    const token = jwt.sign(
      { userId: "user-a", organizationId: "org-a", email: "a@acme.test", role: "ADMIN", tokenVersion: 0 },
      process.env.NEXTAUTH_SECRET!,
    );
    const res = await fetch(`${base}${path}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(3000),
    });
    const answer = await res.text();
    expect(res.status).toBe(500);
    expect(answer).toBe('{"error":"Internal server error"}');
    expect(h.sentry).toHaveLength(1);
    expect(text(h.lines)).toContain("statusCode: 401");
    expect(text([h.sentry, h.lines, h.writes, answer])).not.toContain(MARKER);
  });
});

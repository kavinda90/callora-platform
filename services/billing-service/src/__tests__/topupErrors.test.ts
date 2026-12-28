// CAL-073: a failed top-up never invites a second charge, and the log holds no
// key, cardholder or client secret.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import type { AddressInfo } from "node:net";
import { inspect } from "node:util";

const h = vi.hoisted(() => ({ create: vi.fn(), grant: vi.fn(), attach: vi.fn(), setDefault: vi.fn() }));
vi.mock("@callora/shared", async () => {
  const db = (await vi.importActual<any>("../../../../tests/_helpers/fake-org-db")).fakeOrgDb();
  return {
    ...(await vi.importActual<object>("@callora/shared")),
    prisma: db,
    timeVendorCall: (_v: string, _o: string, fn: () => unknown) => fn(),
  };
});
vi.mock("../middleware/requireAuth.js", () => {
  const authenticate = (req: { user?: unknown }, _res: unknown, next: () => void) => {
    req.user = { userId: "u1", organizationId: "org-a", role: "ADMIN" };
    next();
  };
  return { authenticate, authenticateBilling: authenticate, requireAuth: authenticate, default: authenticate, requireRole: () => (_q: unknown, _s: unknown, next: () => void) => next() };
});
vi.mock("../config.js", () => ({ getServiceSecret: async () => "key-1" }));
vi.mock("stripe", () => ({
  default: class {
    // No earlier payment: only the create matters here.
    paymentIntents = { create: h.create, list: () => (async function* () {})() };
    paymentMethods = { attach: h.attach };
    customers = { update: h.setDefault };
  },
}));

import { prisma } from "@callora/shared";
import router from "../routes/billing.js";

const db = prisma as unknown as {
  reset(): void;
  seed(model: string, row: object): void;
  rows(model: string): { kind?: string; organizationId: string; balanceCents?: number }[];
  failOnce(model: string, op: string): void;
  onRaw(fn: (sql: string, values: unknown[]) => unknown): void;
};

const PRIVATE = ["abcd****wxyz", "Jane Holder", "jane@example.com", "pi_1_secret_9"];
const details = {
  message: "Invalid API Key provided: abcd****wxyz",
  raw: { payment_intent: { client_secret: "pi_1_secret_9", billing: { name: "Jane Holder", email: "jane@example.com" } } },
};
let logged = "";

beforeEach(() => {
  vi.clearAllMocks();
  logged = "";
  db.reset();
  db.seed("tenantProvisioning", { id: "t", organizationId: "org-a", stripeCustomerId: "cus_1", defaultPaymentMethodId: "pm_1" });
  db.onRaw((_sql, [id]) => db.rows("creditLedger").filter((l) => l.organizationId === id));
  vi.spyOn(console, "error").mockImplementation((...a) => void (logged += inspect(a, { depth: 10 })));
});
afterEach(() => void vi.restoreAllMocks());

const topup = () => post("topup", { amountCents: 2500, key: "3f2b8c1e-9d4a-4f6b-8a2e-1c7d5e9f0a3b" });

async function post(route: string, request: object) {
  const app = express();
  app.use(express.json());
  app.use("/api/billing", router);
  const server = app.listen(0, "127.0.0.1");
  await new Promise((ok) => server.once("listening", ok));
  try {
    const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/billing/credits/${route}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(request),
    });
    const body = (await res.json()) as { status?: string; error?: string; code?: string };
    return { status: res.status, body };
  } finally {
    await new Promise((ok) => server.close(ok));
  }
}

describe("a failed top-up", () => {
  it.each([
    ["the credit can't be saved after the charge", () => {
      h.create.mockImplementation(async (params: { amount: number; metadata: object }) => ({
        id: "pi_1", status: "succeeded", currency: "usd", amount_received: params.amount, metadata: params.metadata,
      }));
      db.failOnce("auditLog", "create");
    }],
    ["the connection to Stripe is lost", () => h.create.mockRejectedValue(Object.assign(new Error("x"), { type: "StripeConnectionError", ...details }))],
  ])("says the payment is unconfirmed when %s", async (_name, arrange) => {
    arrange();
    const { status, body } = await topup();
    for (const text of PRIVATE) expect(JSON.stringify(body)).not.toContain(text);
    expect(status).toBe(202);
    expect(body.status).toBe("pending");
    expect(body.error).toMatch(/couldn't confirm this payment yet.*won't be charged twice/);
    expect(body.code).toBeUndefined();
    expect(h.create).toHaveBeenCalledTimes(1);
    expect(db.rows("creditTransaction").map((r) => r.kind)).toEqual(["TOPUP_PENDING"]);
    for (const text of PRIVATE) expect(logged).not.toContain(text);
  });

  it("keeps the text and code of a declined card", async () => {
    h.create.mockRejectedValue(Object.assign(new Error("x"), { type: "StripeCardError", code: "card_declined", raw: details.raw, message: "Your card was declined." }));
    expect(await topup()).toEqual({
      status: 422,
      body: { status: "declined", error: "Your card was declined.", code: "card_declined" },
    });
  });

  it.each(["StripeCardError", "StripeAuthenticationError"])("logs only the kind of a %s", async (type) => {
    h.create.mockRejectedValue(Object.assign(new Error("x"), { type, statusCode: 402, requestId: "req_1", ...details }));
    const { body } = await topup();
    if (type !== "StripeCardError") {
      for (const text of PRIVATE) expect(JSON.stringify(body)).not.toContain(text);
    }
    expect(logged).toContain(type);
    expect(logged).toContain("req_1");
    for (const text of PRIVATE) expect(logged).not.toContain(text);
  });
});

// Stripe refuses a card that belongs to another customer: that is what keeps it out (CAL-249).
describe("a new card", () => {
  const stored = () => (db.rows("tenantProvisioning")[0] as { defaultPaymentMethodId?: string }).defaultPaymentMethodId;

  it("is stored for the caller's own Stripe customer", async () => {
    expect((await post("payment-method", { paymentMethodId: "pm_2" })).status).toBe(200);
    expect(h.attach).toHaveBeenCalledWith("pm_2", { customer: "cus_1" });
    expect(stored()).toBe("pm_2");
  });

  it("isn't used or stored when Stripe refuses it", async () => {
    h.attach.mockRejectedValueOnce(Object.assign(new Error("x"), { type: "StripeInvalidRequestError", statusCode: 400 }));
    expect((await post("payment-method", { paymentMethodId: "pm_2" })).status).toBe(500);
    expect(h.setDefault).not.toHaveBeenCalled();
    expect(stored()).toBe("pm_1");
  });
});

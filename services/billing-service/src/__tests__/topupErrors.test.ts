// CAL-073: a failed top-up never invites a second charge, and the log holds no
// key, cardholder or client secret.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import type { AddressInfo } from "node:net";
import { inspect } from "node:util";

const h = vi.hoisted(() => ({ create: vi.fn(), upsert: vi.fn() }));
vi.mock("@callora/shared", async () => ({
  ...(await vi.importActual<object>("@callora/shared")),
  prisma: {
    tenantProvisioning: { findUnique: async () => ({ stripeCustomerId: "cus_1", defaultPaymentMethodId: "pm_1" }) },
    creditLedger: { upsert: h.upsert },
    auditLog: { create: async () => ({}) },
  },
}));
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
    paymentIntents = { create: h.create };
  },
}));

import router from "../routes/billing.js";

const PRIVATE = ["abcd****wxyz", "Jane Holder", "jane@example.com", "pi_1_secret_9"];
const details = {
  message: "Invalid API Key provided: abcd****wxyz",
  raw: { payment_intent: { client_secret: "pi_1_secret_9", billing: { name: "Jane Holder", email: "jane@example.com" } } },
};
let logged = "";

beforeEach(() => {
  vi.clearAllMocks();
  logged = "";
  vi.spyOn(console, "error").mockImplementation((...a) => void (logged += inspect(a, { depth: 10 })));
});
afterEach(() => void vi.restoreAllMocks());

async function topup() {
  const app = express();
  app.use(express.json());
  app.use("/api/billing", router);
  const server = app.listen(0, "127.0.0.1");
  await new Promise((ok) => server.once("listening", ok));
  try {
    const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/billing/credits/topup`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ amountCents: 2500 }),
    });
    return { status: res.status, body: (await res.json()) as { error?: string; code?: string } };
  } finally {
    await new Promise((ok) => server.close(ok));
  }
}

describe("a failed top-up", () => {
  it.each([
    ["the credit can't be saved after the charge", () => {
      h.create.mockResolvedValue({ id: "pi_1", status: "succeeded" });
      h.upsert.mockRejectedValue(new Error("db down"));
    }],
    ["the connection to Stripe is lost", () => h.create.mockRejectedValue(Object.assign(new Error("x"), { type: "StripeConnectionError", ...details }))],
  ])("says the payment is unconfirmed when %s", async (_name, arrange) => {
    arrange();
    const { status, body } = await topup();
    expect(status).toBe(500);
    expect(body.error).toMatch(/may have been charged\. Contact support before you try again/);
    expect(body.code).toBeUndefined();
  });

  it("keeps the text and code of a declined card", async () => {
    h.create.mockRejectedValue(Object.assign(new Error("x"), { type: "StripeCardError", code: "card_declined", raw: details.raw, message: "Your card was declined." }));
    expect((await topup()).body).toEqual({ error: "Your card was declined.", code: "card_declined" });
  });

  it.each(["StripeCardError", "StripeAuthenticationError"])("logs only the kind of a %s", async (type) => {
    h.create.mockRejectedValue(Object.assign(new Error("x"), { type, statusCode: 402, requestId: "req_1", ...details }));
    await topup();
    expect(logged).toContain(type);
    expect(logged).toContain("req_1");
    for (const text of PRIVATE) expect(logged).not.toContain(text);
  });
});

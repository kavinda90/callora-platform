/**
 * CAL-006 — Stripe webhook: signature verification, raw-body handling, idempotency.
 * Signatures are produced with the real `stripe` library, exactly as Stripe signs them.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import Stripe from "stripe";

const WEBHOOK_SECRET = "whsec_test_callora_0123456789";

const db = vi.hoisted(() => ({
  subscription: { update: vi.fn(async () => ({})), findFirst: vi.fn(async () => null) },
  organization: { update: vi.fn(async () => ({})), findUnique: vi.fn(async () => ({ name: "Acme" })) },
  auditLog: { create: vi.fn(async () => ({})) },
  stripeWebhookEvent: {
    findUnique: vi.fn(async () => null),
    create: vi.fn(async () => ({})),
    upsert: vi.fn(async () => ({})),
    update: vi.fn(async () => ({})),
  },
}));

vi.mock("@callora/shared", () => ({
  isOrgClosed: vi.fn(async () => false),
  prisma: db,
  timeVendorCall: (_v: string, _op: string, fn: () => unknown) => fn(),
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  getSecret: vi.fn(async (name: string) =>
    name === "STRIPE_WEBHOOK_SECRET" ? WEBHOOK_SECRET : name === "STRIPE_SECRET_KEY" ? "sk_test_dummy" : ""
  ),
  getSecretSync: vi.fn(() => ""),
}));

import { mountStripeWebhook, mountBillingRoutes } from "../app.js";

// Same order as createApp(): raw-body webhook first, then the JSON parser.
const app = express();
mountStripeWebhook(app);
app.use(express.json());
mountBillingRoutes(app);

const stripe = new Stripe("sk_test_dummy", { apiVersion: "2024-06-20" as any });

function event(id: string, type = "checkout.session.completed") {
  return {
    id,
    object: "event",
    type,
    created: Math.floor(Date.now() / 1000),
    data: {
      object: {
        id: "cs_test_1",
        object: "checkout.session",
        customer: "cus_123",
        subscription: "sub_123",
        metadata: { organizationId: "org-1" },
        client_reference_id: "org-1",
      },
    },
  };
}

async function deliver(body: string, signature?: string, contentType = "application/json") {
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((r) => server.once("listening", () => r()));
  const { port } = server.address() as AddressInfo;
  try {
    return await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = http.request(
        {
          host: "127.0.0.1",
          port,
          method: "POST",
          path: "/api/billing/webhook",
          headers: {
            "content-type": contentType,
            "content-length": Buffer.byteLength(body),
            ...(signature ? { "stripe-signature": signature } : {}),
          },
        },
        (res) => {
          let raw = "";
          res.on("data", (c) => (raw += c));
          res.on("end", () => resolve({ status: res.statusCode ?? 0, body: raw }));
        }
      );
      req.on("error", reject);
      req.end(body);
    });
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
}

const sign = (payload: string, secret = WEBHOOK_SECRET) =>
  stripe.webhooks.generateTestHeaderString({ payload, secret });

beforeEach(() => {
  vi.clearAllMocks();
  delete process.env.CALLING_SERVICE_URL; // don't fire provisioning in tests
});

describe("POST /api/billing/webhook (Stripe)", () => {
  it("accepts a correctly signed event and activates the subscription", async () => {
    const payload = JSON.stringify(event("evt_ok"));
    const res = await deliver(payload, sign(payload));

    expect(res.status).toBe(200);
    expect(db.subscription.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { organizationId: "org-1" },
        data: expect.objectContaining({ status: "ACTIVE", stripeCustomerId: "cus_123" }),
      })
    );
  });

  it("verifies the raw bytes: the JSON parser mounted after it doesn't break signatures", async () => {
    // Whitespace/ordering that JSON.parse + re-stringify would change.
    const payload = `{ "id": "evt_raw",  "object":"event", "type":"checkout.session.completed", "created": ${Math.floor(
      Date.now() / 1000
    )}, "data": {"object": {"id":"cs_1","customer":"cus_9","subscription":"sub_9","metadata":{"organizationId":"org-1"}}} }`;
    const res = await deliver(payload, sign(payload));
    expect(res.status).toBe(200);
  });

  it("rejects a missing signature with 400 and touches nothing", async () => {
    const res = await deliver(JSON.stringify(event("evt_nosig")));
    expect(res.status).toBe(400);
    expect(db.subscription.update).not.toHaveBeenCalled();
    expect(db.organization.update).not.toHaveBeenCalled();
  });

  it("rejects a signature made with a different secret", async () => {
    const payload = JSON.stringify(event("evt_badsig"));
    const res = await deliver(payload, sign(payload, "whsec_attacker"));
    expect(res.status).toBe(400);
    expect(db.subscription.update).not.toHaveBeenCalled();
  });

  it("rejects a tampered body (signature for different bytes)", async () => {
    const original = JSON.stringify(event("evt_tamper"));
    const tampered = original.replace('"org-1"', '"org-attacker"');
    const res = await deliver(tampered, sign(original));
    expect(res.status).toBe(400);
    expect(db.subscription.update).not.toHaveBeenCalled();
  });

  it("rejects a replayed signature older than Stripe's tolerance window", async () => {
    const payload = JSON.stringify(event("evt_old"));
    const old = stripe.webhooks.generateTestHeaderString({
      payload,
      secret: WEBHOOK_SECRET,
      timestamp: Math.floor(Date.now() / 1000) - 60 * 60, // 1 hour ago
    });
    const res = await deliver(payload, old);
    expect(res.status).toBe(400);
  });

  // ---- Known gap (CAL-026) -----------------------------------------------------------------
  // Stripe delivers at least once and retries. The StripeWebhookEvent table exists but the
  // handler never uses it, so a redelivered event is processed again. `it.fails` passes while
  // the gap exists; switch to `it` when CAL-026 lands.
  it.fails("KNOWN GAP: a redelivered event (same id) is processed only once", async () => {
    const payload = JSON.stringify(event("evt_dupe"));
    await deliver(payload, sign(payload));
    await deliver(payload, sign(payload));
    expect(db.subscription.update).toHaveBeenCalledTimes(1);
  });
});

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

const db = vi.hoisted(() => {
  // The event table, kept for real: the claim on an event lives in it.
  type Claim = { id: string; receivedAt: Date; processedAt: Date | null };
  type Where = { id: string; receivedAt?: Date | { lt: Date } };
  const events = new Map<string, Claim>();
  const db = {
    events,
    subscription: {
      findUnique: vi.fn(async () => ({ stripeSubscriptionId: null })),
      updateMany: vi.fn(async () => ({ count: 1 })),
      findFirst: vi.fn(async () => null),
    },
    organization: { updateMany: vi.fn(async () => ({ count: 1 })), findUnique: vi.fn(async () => ({ name: "Acme" })) },
    auditLog: { create: vi.fn(async () => ({})) },
    plan: { findFirst: vi.fn(async () => null) },
    stripeWebhookEvent: {
      createMany: vi.fn(async ({ data: [row] }: { data: Claim[] }) => {
        if (events.has(row.id)) return { count: 0 };
        events.set(row.id, { ...row, processedAt: null });
        return { count: 1 };
      }),
      updateMany: vi.fn(async ({ where, data }: { where: Where; data: Partial<Claim> }) => {
        const row = events.get(where.id);
        const at = where.receivedAt;
        if (!row || !at) return { count: 0 };
        // A takeover asks for an old, unfinished claim; completing asks for our own.
        const matches =
          at instanceof Date ? +row.receivedAt === +at : !row.processedAt && row.receivedAt < at.lt;
        if (!matches) return { count: 0 };
        Object.assign(row, data);
        return { count: 1 };
      }),
      findUnique: vi.fn(async ({ where }: { where: Where }) => events.get(where.id) ?? null),
      deleteMany: vi.fn(async ({ where }: { where: Where }) => ({ count: events.delete(where.id) ? 1 : 0 })),
    },
    $transaction: async (fn: (tx: unknown) => unknown): Promise<unknown> => fn(db),
  };
  return db;
});

// The signature check stays real; reading from Stripe is faked.
const retrieveSubscription = vi.hoisted(() =>
  vi.fn(async (id: string) => ({ id, status: "active", current_period_end: 1_900_000_000, created: 1 }))
);
vi.mock("../services/stripe.js", async () => ({
  ...(await vi.importActual<object>("../services/stripe.js")),
  retrieveSubscription,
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
  db.events.clear();
  delete process.env.CALLING_SERVICE_URL; // don't fire provisioning in tests
});

describe("POST /api/billing/webhook (Stripe)", () => {
  it("accepts a correctly signed event and activates the subscription", async () => {
    const payload = JSON.stringify(event("evt_ok"));
    const res = await deliver(payload, sign(payload));

    expect(res.status).toBe(200);
    expect(db.subscription.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { organizationId: "org-1", stripeSubscriptionId: null },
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
    expect(db.stripeWebhookEvent.createMany).not.toHaveBeenCalled();
    expect(db.subscription.updateMany).not.toHaveBeenCalled();
    expect(db.organization.updateMany).not.toHaveBeenCalled();
  });

  it("rejects a signature made with a different secret", async () => {
    const payload = JSON.stringify(event("evt_badsig"));
    const res = await deliver(payload, sign(payload, "whsec_attacker"));
    expect(res.status).toBe(400);
    expect(db.stripeWebhookEvent.createMany).not.toHaveBeenCalled();
    expect(db.subscription.updateMany).not.toHaveBeenCalled();
  });

  it("rejects a tampered body (signature for different bytes)", async () => {
    const original = JSON.stringify(event("evt_tamper"));
    const tampered = original.replace('"org-1"', '"org-attacker"');
    const res = await deliver(tampered, sign(original));
    expect(res.status).toBe(400);
    expect(db.subscription.updateMany).not.toHaveBeenCalled();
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

  // ---- One event, processed once (CAL-026) ----------------------------------------------------
  it("processes a redelivered event (same id) only once", async () => {
    const payload = JSON.stringify(event("evt_dupe"));
    expect((await deliver(payload, sign(payload))).status).toBe(200);
    expect((await deliver(payload, sign(payload))).status).toBe(200);
    expect(db.subscription.updateMany).toHaveBeenCalledTimes(1);
  });

  it("processes the next delivery in full after a failure", async () => {
    vi.spyOn(console, "error").mockImplementationOnce(() => undefined);
    retrieveSubscription.mockRejectedValueOnce(new Error("stripe down"));
    const payload = JSON.stringify(event("evt_retry"));
    expect((await deliver(payload, sign(payload))).status).toBe(500);
    expect(db.events.size).toBe(0);
    expect((await deliver(payload, sign(payload))).status).toBe(200);
    expect(db.subscription.updateMany).toHaveBeenCalledTimes(1);
  });

  it.each([
    [9, 409, 0],
    [11, 200, 1],
  ])("an unfinished claim %i minutes old answers %i", async (minutes, status, writes) => {
    db.events.set("evt_held", { id: "evt_held", receivedAt: new Date(Date.now() - minutes * 60_000), processedAt: null });
    const payload = JSON.stringify(event("evt_held"));
    expect((await deliver(payload, sign(payload))).status).toBe(status);
    expect(db.subscription.updateMany).toHaveBeenCalledTimes(writes);
  });

  it("records no event that it doesn't act on", async () => {
    const payload = JSON.stringify(event("evt_other", "payment_intent.succeeded"));
    expect((await deliver(payload, sign(payload))).status).toBe(200);
    expect(db.stripeWebhookEvent.createMany).not.toHaveBeenCalled();
  });
});

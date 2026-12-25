/**
 * CAL-006 — GoHighLevel webhook (/api/ghl-webhook): signature + tenant routing.
 *
 * The current verifier expects a hex HMAC-SHA256 of the body with a shared
 * GHL_WEBHOOK_SECRET. GoHighLevel Marketplace webhooks are signed asymmetrically
 * with GHL's private key: Ed25519 in `X-GHL-Signature` (current) and RSA-SHA256 in
 * `X-WH-Signature` (legacy, retired 2026-09-01). So genuine GHL deliveries are
 * rejected today — documented below with it.fails and tracked as CAL-028.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import http from "node:http";
import crypto from "node:crypto";
import type { AddressInfo } from "node:net";
import express from "express";

const SHARED_SECRET = "ghl-shared-test-secret";

const m = vi.hoisted(() => ({
  findFirst: vi.fn(),
  ingestContact: vi.fn(async () => undefined),
  ingestOpp: vi.fn(async () => undefined),
  inbound: vi.fn(async () => undefined),
  secret: { value: "ghl-shared-test-secret" as string },
  closed: vi.fn(async (_organizationId: string) => false),
}));

vi.mock("@callora/shared", () => ({
  prisma: { ghlConnection: { findFirst: m.findFirst } },
  isOrgClosed: m.closed,
  getSecret: vi.fn(async (name: string) => (name === "GHL_WEBHOOK_SECRET" ? m.secret.value : "")),
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("../services/ghlSync.js", () => ({
  ingestGhlContact: m.ingestContact,
  ingestGhlOpportunity: m.ingestOpp,
  handleInboundMessage: m.inbound,
}));
vi.mock("../services/ghlClient.js", () => ({ exchangeCodeForTokens: vi.fn() }));
vi.mock("../routes/ghl.js", () => ({ verifyState: vi.fn(() => null) }));

import { ghlWebhookRouter } from "../routes/ghlPublic.js";

const app = express();
app.use("/api/ghl-webhook", ghlWebhookRouter);

async function deliver(body: string, headers: Record<string, string> = {}) {
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((r) => server.once("listening", () => r()));
  const { port } = server.address() as AddressInfo;
  try {
    return await new Promise<{ status: number; body: any }>((resolve, reject) => {
      const req = http.request(
        {
          host: "127.0.0.1",
          port,
          method: "POST",
          path: "/api/ghl-webhook",
          headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body), ...headers },
        },
        (res) => {
          let raw = "";
          res.on("data", (c) => (raw += c));
          res.on("end", () => resolve({ status: res.statusCode ?? 0, body: raw ? JSON.parse(raw) : null }));
        }
      );
      req.on("error", reject);
      req.end(body);
    });
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
}

const hmacHex = (body: string, key = SHARED_SECRET) => crypto.createHmac("sha256", key).update(body).digest("hex");
const contactEvent = (locationId = "loc-1") =>
  JSON.stringify({ type: "ContactCreate", locationId, id: "ghl-contact-1", email: "a@b.test" });

beforeEach(() => {
  vi.clearAllMocks();
  m.secret.value = SHARED_SECRET;
  delete process.env.GHL_WEBHOOK_PUBLIC_KEY;
  m.findFirst.mockImplementation(async ({ where }: any) =>
    where.ghlLocationId === "loc-1" && where.status === "ACTIVE" ? { organizationId: "org-1" } : null
  );
});

describe("POST /api/ghl-webhook — signature", () => {
  it("rejects a delivery with no signature", async () => {
    const res = await deliver(contactEvent());
    expect(res.status).toBe(401);
    expect(m.findFirst).not.toHaveBeenCalled();
    expect(m.ingestContact).not.toHaveBeenCalled();
  });

  it("rejects a signature made with another key", async () => {
    const body = contactEvent();
    const res = await deliver(body, { "x-ghl-signature": hmacHex(body, "attacker") });
    expect(res.status).toBe(401);
    expect(m.ingestContact).not.toHaveBeenCalled();
  });

  it("rejects everything when the webhook secret isn't configured", async () => {
    m.secret.value = "";
    const body = contactEvent();
    const res = await deliver(body, { "x-ghl-signature": hmacHex(body, "") });
    expect(res.status).toBe(401);
  });

  it("rejects a tampered body", async () => {
    const original = contactEvent("loc-1");
    const tampered = original.replace("a@b.test", "attacker@evil.test");
    expect((await deliver(tampered, { "x-ghl-signature": hmacHex(original) })).status).toBe(401);
    expect(m.ingestContact).not.toHaveBeenCalled();
  });
});

describe("POST /api/ghl-webhook — tenant routing (with a valid signature)", () => {
  it("routes a contact event to the org that owns the GHL location", async () => {
    const body = contactEvent("loc-1");
    const res = await deliver(body, { "x-ghl-signature": hmacHex(body) });

    expect(res.status).toBe(202);
    expect(m.ingestContact).toHaveBeenCalledWith(
      expect.objectContaining({ organizationId: "org-1", ghlContactId: "ghl-contact-1" })
    );
  });

  it("stores nothing for an organisation that is being deleted (CAL-070)", async () => {
    m.closed.mockResolvedValueOnce(true);
    const body = contactEvent("loc-1");
    const res = await deliver(body, { "x-ghl-signature": hmacHex(body) });

    expect(res.status).toBeLessThan(300);
    expect(m.closed).toHaveBeenCalledWith("org-1");
    expect(m.ingestContact).not.toHaveBeenCalled();
  });

  it("ignores locations with no ACTIVE connection (no cross-tenant writes)", async () => {
    const body = contactEvent("loc-unknown");
    const res = await deliver(body, { "x-ghl-signature": hmacHex(body) });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ignored: "no_org" });
    expect(m.ingestContact).not.toHaveBeenCalled();
  });
});

// ---- Known gap (CAL-028) -------------------------------------------------------------------
describe("GHL's real signing scheme", () => {
  it.fails("KNOWN GAP: accepts a delivery signed with Ed25519 in X-GHL-Signature (verified with GHL's public key)", async () => {
    // Stand-in for GHL's key pair; the fix will verify against GHL's published public key.
    const { privateKey, publicKey } = crypto.generateKeyPairSync("ed25519");
    process.env.GHL_WEBHOOK_PUBLIC_KEY = publicKey.export({ type: "spki", format: "pem" }).toString();
    const body = contactEvent("loc-1");
    const sig = crypto.sign(null, Buffer.from(body), privateKey).toString("base64");

    const res = await deliver(body, { "x-ghl-signature": sig });
    expect(res.status).toBe(202);
  });
});

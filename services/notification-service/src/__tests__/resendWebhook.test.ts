/**
 * CAL-006 — Resend webhook (/api/email/webhook/resend): signature + idempotency.
 *
 * Resend delivers webhooks through Svix: headers svix-id / svix-timestamp /
 * svix-signature ("v1,<base64 HMAC-SHA256 of `${id}.${timestamp}.${body}`>"), keyed by
 * the base64 part of a "whsec_…" secret. The current verifier instead expects a hex
 * HMAC of the body alone, so genuine Resend deliveries are rejected — documented
 * below with it.fails and tracked as CAL-027.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import http from "node:http";
import crypto from "node:crypto";
import type { AddressInfo } from "node:net";
import express from "express";

// "whsec_" + base64(key bytes), as Resend/Svix issue them.
const KEY = Buffer.from("resend-test-signing-key-0123456789");
const SECRET = vi.hoisted(() => ({ value: "" }));
SECRET.value = `whsec_${KEY.toString("base64")}`;

// Every prisma.<model>.<method> is an async vi.fn() returning null unless overridden.
const prismaMock = vi.hoisted(() => {
  const models = new Map<string, Record<string, any>>();
  return new Proxy(
    {},
    {
      get(_t, model: string) {
        if (!models.has(model)) {
          const methods: Record<string, any> = {};
          models.set(
            model,
            new Proxy(methods, {
              get(m, method: string) {
                if (!m[method]) m[method] = vi.fn(async () => null);
                return m[method];
              },
            })
          );
        }
        return models.get(model);
      },
    }
  ) as any;
});

vi.mock("@callora/shared", () => ({ prisma: prismaMock }));
vi.mock("../config.js", () => ({
  getServiceSecretSync: vi.fn(() => {
    if (!SECRET.value) throw new Error("not set");
    return SECRET.value;
  }),
}));
vi.mock("../lib/webhookEmit.js", () => ({ emitTenantEvent: vi.fn(async () => undefined) }));

import resendWebhookRouter from "../routes/resendWebhook.js";

// Same mount as app.ts mountResendWebhook(): raw-body router under /api/email.
const app = express();
app.use("/api/email", resendWebhookRouter);

async function deliver(body: string, headers: Record<string, string>) {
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
          path: "/api/email/webhook/resend",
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

const bounce = (id = "evt_1") =>
  JSON.stringify({ id, type: "email.bounced", data: { email_id: "msg_1", to: "Gone@Example.test" } });

/** What the code currently accepts: hex HMAC of the body with the raw secret string. */
const legacyHex = (body: string, secret = SECRET.value) =>
  crypto.createHmac("sha256", secret).update(body).digest("hex");

/** What Resend actually sends (Svix). */
function svixHeaders(body: string, key = KEY) {
  const id = "msg_2Lh9";
  const ts = Math.floor(Date.now() / 1000).toString();
  const sig = crypto.createHmac("sha256", key).update(`${id}.${ts}.${body}`).digest("base64");
  return { "svix-id": id, "svix-timestamp": ts, "svix-signature": `v1,${sig}` };
}

beforeEach(() => {
  vi.clearAllMocks();
  SECRET.value = `whsec_${KEY.toString("base64")}`;
  prismaMock.resendWebhookEvent.findUnique.mockResolvedValue(null);
  prismaMock.emailLog.findFirst.mockResolvedValue({ id: "log-1", organizationId: "org-1" });
});

describe("POST /api/email/webhook/resend", () => {
  it("rejects a delivery with no signature, without recording or processing it", async () => {
    const res = await deliver(bounce(), {});
    expect(res.status).toBe(400);
    expect(prismaMock.resendWebhookEvent.upsert).not.toHaveBeenCalled();
    expect(prismaMock.emailSuppression.upsert).not.toHaveBeenCalled();
  });

  it("rejects a signature made with a different secret", async () => {
    const body = bounce();
    const res = await deliver(body, { "resend-signature": legacyHex(body, "whsec_attacker") });
    expect(res.status).toBe(400);
    expect(prismaMock.emailSuppression.upsert).not.toHaveBeenCalled();
  });

  it("returns 500 (and processes nothing) when RESEND_WEBHOOK_SECRET isn't configured", async () => {
    SECRET.value = "";
    const body = bounce();
    const res = await deliver(body, { "resend-signature": legacyHex(body, "") });
    expect(res.status).toBe(500);
    expect(prismaMock.emailSuppression.upsert).not.toHaveBeenCalled();
  });

  it("with a valid signature, a bounce suppresses the recipient (lower-cased) for that org", async () => {
    const body = bounce();
    const res = await deliver(body, { "resend-signature": legacyHex(body) });

    expect(res.status).toBe(200);
    expect(prismaMock.emailSuppression.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({ email: "gone@example.test", organizationId: "org-1", reason: "BOUNCED" }),
      })
    );
  });

  it("is idempotent: an already-processed event id is acknowledged and skipped", async () => {
    prismaMock.resendWebhookEvent.findUnique.mockResolvedValue({ id: "evt_1", processedAt: new Date() });
    const body = bounce("evt_1");
    const res = await deliver(body, { "resend-signature": legacyHex(body) });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ idempotent: true });
    expect(prismaMock.emailSuppression.upsert).not.toHaveBeenCalled();
  });

  // ---- Known gap (CAL-027) -----------------------------------------------------------------
  it.fails("KNOWN GAP: accepts a genuine Resend delivery (Svix v1 signature over id.timestamp.body)", async () => {
    const body = bounce("evt_real");
    const res = await deliver(body, svixHeaders(body));
    expect(res.status).toBe(200);
  });
});

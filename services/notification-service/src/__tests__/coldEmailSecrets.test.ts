/**
 * CAL-019 — cold-email unsubscribe links and tracking hashes.
 *
 * Unsubscribe links in cold emails must verify at the public unsubscribe endpoint
 * (a CASL / CAN-SPAM requirement). They used to be signed with COLD_EMAIL_TRACK_SECRET
 * when set, while the endpoint verifies with NEXTAUTH_SECRET — so every link broke as
 * soon as the documented production setting was applied. Secrets also had public
 * hard-coded fallbacks, letting anyone forge tracking/unsubscribe URLs.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import jwt from "jsonwebtoken";
import { prisma } from "@callora/shared";
import { renderColdEmail, signTrackingHash, verifyTrackingHash, type RenderArgs } from "../lib/coldEmailRender.js";
import emailComplianceRouter from "../routes/emailCompliance.js";

vi.mock("@callora/shared", () => ({
  prisma: {
    emailSuppression: { upsert: vi.fn(async () => ({})) },
    emailLog: { update: vi.fn(async () => ({})) },
    emailSend: { findUnique: vi.fn(async () => null), update: vi.fn(async () => ({})) },
    coldRecipient: { update: vi.fn(async () => ({})), updateMany: vi.fn(async () => ({ count: 1 })) },
  },
}));

const app = express();
app.use(express.json());
app.use("/api/email", emailComplianceRouter);

async function post(path: string): Promise<number> {
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((r) => server.once("listening", () => r()));
  const { port } = server.address() as AddressInfo;
  try {
    return await new Promise<number>((resolve, reject) => {
      const req = http.request({ host: "127.0.0.1", port, method: "POST", path }, (res) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode ?? 0));
      });
      req.on("error", reject);
      req.end();
    });
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
}

const ARGS: RenderArgs = {
  sendId: "send-1",
  recipientId: "rcpt-1",
  recipientEmail: "Prospect@Example.test",
  organizationId: "org-1",
  fromName: "Acme",
  signatureHtml: null,
  subjectTemplate: "Hi {{email}}",
  bodyTemplate: '<p>Hello</p><a href="https://acme.test/offer">Offer</a>',
  textBodyTemplate: null,
  vars: {},
  isFirstStep: false,
};

function unsubTokenFrom(html: string): string {
  const m = html.match(/\/api\/email\/unsubscribe\?t=([^"&]+)/);
  if (!m) throw new Error("no unsubscribe link in rendered email");
  return decodeURIComponent(m[1]);
}

const saved = { ...process.env };
beforeEach(() => {
  vi.clearAllMocks();
  process.env.NEXTAUTH_SECRET = "nextauth-test-secret";
  process.env.COLD_EMAIL_TRACK_SECRET = "a-different-tracking-secret";
});
afterEach(() => {
  process.env = { ...saved };
});

describe("cold-email unsubscribe links", () => {
  it("verify at the unsubscribe endpoint even when COLD_EMAIL_TRACK_SECRET is set (as prod docs require)", async () => {
    const { html, headers } = renderColdEmail(ARGS);
    const token = unsubTokenFrom(html);

    expect(headers["List-Unsubscribe"]).toContain(encodeURIComponent(token));
    const status = await post(`/api/email/unsubscribe?t=${encodeURIComponent(token)}`);

    expect(status).toBe(204);
    expect(prisma.emailSuppression.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({ email: "prospect@example.test", organizationId: "org-1", reason: "UNSUBSCRIBED" }),
      })
    );
  });

  it("also verify when only NEXTAUTH_SECRET is set", async () => {
    delete process.env.COLD_EMAIL_TRACK_SECRET;
    const token = unsubTokenFrom(renderColdEmail(ARGS).html);
    expect(await post(`/api/email/unsubscribe?t=${encodeURIComponent(token)}`)).toBe(204);
  });

  it.each(["fallback_track_secret", "fallback_secret", "a-different-tracking-secret"])(
    'rejects a token signed with "%s"',
    async (key) => {
      const forged = jwt.sign({ recipient: "victim@example.test", orgId: "org-1" }, key);
      expect(await post(`/api/email/unsubscribe?t=${encodeURIComponent(forged)}`)).toBe(400);
      expect(prisma.emailSuppression.upsert).not.toHaveBeenCalled();
    }
  );

  it("refuses to render an email when no signing secret is configured (no forgeable links go out)", () => {
    delete process.env.NEXTAUTH_SECRET;
    delete process.env.COLD_EMAIL_TRACK_SECRET;
    expect(() => renderColdEmail(ARGS)).toThrow(/not configured/);
  });
});

describe("tracking hashes", () => {
  it("round-trip with the configured secret", () => {
    const hash = signTrackingHash("send-42");
    expect(verifyTrackingHash("send-42", hash)).toBe(true);
    expect(verifyTrackingHash("send-43", hash)).toBe(false);
  });

  it("are not computable with the old public fallback key", async () => {
    const crypto = await import("node:crypto");
    const forged = crypto.createHmac("sha256", "fallback_track_secret").update("send-42").digest("hex").slice(0, 16);
    expect(verifyTrackingHash("send-42", forged)).toBe(false);
  });

  it("fail closed (reject everything) when no secret is configured", () => {
    const hash = signTrackingHash("send-42");
    delete process.env.NEXTAUTH_SECRET;
    delete process.env.COLD_EMAIL_TRACK_SECRET;
    expect(verifyTrackingHash("send-42", hash)).toBe(false);
  });
});

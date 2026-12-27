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
import { fakeDb } from "./helpers/fakePrisma.js";
import { renderColdEmail, signTrackingHash, verifyTrackingHash, type RenderArgs } from "../lib/coldEmailRender.js";
import emailComplianceRouter from "../routes/emailCompliance.js";

const reportError = vi.hoisted(() => vi.fn());
vi.mock("@callora/shared", async () => ({ prisma: (await import("./helpers/fakePrisma.js")).fakeDb.client, reportError }));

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

const suppressed = () =>
  fakeDb.rows("emailSuppression").map((r) => [r.email, r.organizationId, r.reason, r.source]);

const saved = { ...process.env };
beforeEach(() => {
  fakeDb.reset();
  reportError.mockClear();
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
    expect(suppressed()).toEqual([["prospect@example.test", "org-1", "UNSUBSCRIBED", "ONE_CLICK"]]);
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
      expect(suppressed()).toEqual([]);
    }
  );

  it("refuses to render an email in production without a public address for the link", () => {
    process.env.NODE_ENV = "production";
    delete process.env.PUBLIC_GATEWAY_URL;
    delete process.env.APP_URL;
    expect(() => renderColdEmail(ARGS)).toThrow(/not configured/);
    process.env.APP_URL = "https://app.example";
    expect(() => renderColdEmail(ARGS)).not.toThrow();
  });

  it("refuses to render an email when no signing secret is configured (no forgeable links go out)", () => {
    delete process.env.NEXTAUTH_SECRET;
    delete process.env.COLD_EMAIL_TRACK_SECRET;
    expect(() => renderColdEmail(ARGS)).toThrow(/not configured/);
  });
});

describe("an unsubscribe is saved (CAL-206)", () => {
  const link = (orgId: string | null = "org-1") =>
    `/api/email/unsubscribe?t=${encodeURIComponent(jwt.sign({ recipient: "Prospect@Example.test", orgId }, "nextauth-test-secret"))}`;
  const click = async (path: string) => {
    const server = app.listen(0, "127.0.0.1");
    await new Promise<void>((r) => server.once("listening", () => r()));
    try {
      const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`, { redirect: "manual" });
      return res.headers.get("location")?.replace(/^https?:\/\/[^/]+/, "");
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  };

  it("when the organisation has been deleted: for everybody", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    fakeDb.failOnce("emailSuppression", "create", Object.assign(new Error("fk"), { code: "P2003" }));
    expect(await post(link())).toBe(204);
    expect(suppressed()).toEqual([["prospect@example.test", null, "UNSUBSCRIBED", "ONE_CLICK"]]);
  });

  it("when the link names no organisation", async () => {
    expect(await post(link(null))).toBe(204);
    expect(suppressed()).toEqual([["prospect@example.test", null, "UNSUBSCRIBED", "ONE_CLICK"]]);
  });

  it("twice is once, and a complaint stays a complaint", async () => {
    await post(link());
    await post(link());
    expect(suppressed()).toHaveLength(1);
    fakeDb.reset();
    fakeDb.seed("emailSuppression", { email: "prospect@example.test", organizationId: "org-1", reason: "COMPLAINED", source: "RESEND" });
    expect(await post(link())).toBe(204);
    expect(suppressed()).toEqual([["prospect@example.test", "org-1", "COMPLAINED", "RESEND"]]);
  });

  it("the browser is told whether it worked, and a failure is reported", async () => {
    expect(await click(link())).toBe("/unsubscribe/success");
    expect(await click("/api/email/unsubscribe?t=x")).toBe("/unsubscribe/error");
    expect(reportError).not.toHaveBeenCalled();
    for (const act of [click, post]) {
      fakeDb.failOnce("emailSuppression", "findFirst", new Error("database away"));
      expect(await act(link())).toBe(act === click ? "/unsubscribe/error" : 500);
    }
    expect(reportError).toHaveBeenCalledTimes(2);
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

/**
 * CAL-067 — billing-service, through its real createApp: checkout with no Stripe
 * key answers 500 and billing keeps serving.
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import jwt from "jsonwebtoken";
import type { AddressInfo } from "node:net";

const h = vi.hoisted(() => {
  process.env.NEXTAUTH_SECRET = "test-nextauth-secret-0123456789abcdef";
  return {
    logLines: [] as string[],
    role: "ADMIN",
    findSubscription: vi.fn(),
  };
});

vi.mock("../../../../shared/src/observability/logger", async () => {
  const { default: pino } = await import("pino");
  const logger = pino({ base: undefined }, { write: (line: string) => void h.logLines.push(line) });
  return { logger, withRequestId: () => logger };
});
vi.mock("@callora/shared", async () => ({
  ...(await vi.importActual<object>("@callora/shared")),
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  prisma: {
    user: {
      findUnique: async () => ({
        tokenVersion: 0,
        organizationId: "org-a",
        role: h.role,
        emailVerified: true,
        organization: { status: "ACTIVE" },
      }),
    },
    plan: { findUnique: async () => ({ tier: "STARTER", stripePriceId: "price_1" }) },
    subscription: { findUnique: h.findSubscription },
  },
  getSecret: async () => "",
  getSecretSync: () => "",
}));

import { createApp } from "../app.js";

let port = 0;
let close: () => void;
beforeAll(async () => {
  const server = createApp().listen(0, "127.0.0.1");
  await new Promise<void>((r) => server.once("listening", () => r()));
  port = (server.address() as AddressInfo).port;
  close = () => {
    server.closeAllConnections();
    server.close();
  };
});
afterAll(() => close());
beforeEach(() => {
  h.logLines.length = 0;
  h.role = "ADMIN";
  h.findSubscription.mockReset().mockResolvedValue(null);
});

async function checkout(role = "ADMIN") {
  h.role = role;
  const token = jwt.sign(
    { userId: "user-a", organizationId: "org-a", email: "a@acme.test", role, tokenVersion: 0 },
    process.env.NEXTAUTH_SECRET!
  );
  const res = await fetch(`http://127.0.0.1:${port}/api/billing/checkout`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ planTier: "STARTER" }),
    signal: AbortSignal.timeout(3000),
  });
  return { status: res.status, body: await res.text() };
}

describe("POST /api/billing/checkout with no Stripe key", () => {
  it("answers 500 with the generic body, every time, and other routes keep working", async () => {
    for (let attempt = 0; attempt < 2; attempt++) {
      h.logLines.length = 0;
      expect(await checkout()).toEqual({ status: 500, body: '{"error":"Internal server error"}' });
      expect(h.logLines).toHaveLength(1);
      expect(JSON.parse(h.logLines[0])).toMatchObject({ app: "billing-service", route: "/api/billing/checkout" });
      expect(h.logLines[0]).not.toContain("STRIPE_SECRET_KEY");
    }
    // The role check still answers 403, before anything is read.
    h.findSubscription.mockClear();
    expect((await checkout("MEMBER")).status).toBe(403);
    expect(h.findSubscription).not.toHaveBeenCalled();
    expect((await fetch(`http://127.0.0.1:${port}/health`)).status).toBeLessThan(600);
  });
});

/** CAL-067 — the Stripe webhook never answers 2xx for an event it could not process. */
import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import type { AddressInfo } from "node:net";
import Stripe from "stripe";

const h = vi.hoisted(() => {
  process.env.NEXTAUTH_SECRET = "test-nextauth-secret-0123456789abcdef";
  return { fail: vi.fn(async () => {
    throw new Error("MARKER-db");
  }) };
});

vi.mock("@callora/shared", async () => ({
  ...(await vi.importActual<object>("@callora/shared")),
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  // Every database call of the handler fails.
  prisma: new Proxy({}, { get: () => new Proxy({}, { get: () => h.fail }) }),
  getSecret: async (name: string) => (name === "STRIPE_WEBHOOK_SECRET" ? "whsec_crash_guard_test" : "sk_test_dummy"),
  getSecretSync: () => "",
}));

import { createApp } from "../app.js";

let port = 0;
let close: () => void;
beforeAll(async () => {
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  const server = createApp().listen(0, "127.0.0.1");
  await new Promise<void>((r) => server.once("listening", () => r()));
  port = (server.address() as AddressInfo).port;
  close = () => {
    server.closeAllConnections();
    server.close();
  };
});
afterAll(() => {
  close();
  vi.restoreAllMocks();
});

async function deliver(body: string, signature: string) {
  const res = await fetch(`http://127.0.0.1:${port}/api/billing/webhook`, {
    method: "POST",
    headers: { "content-type": "application/json", "stripe-signature": signature },
    body,
    signal: AbortSignal.timeout(3000),
  });
  return res.status;
}

const body = JSON.stringify({
  id: "evt_1",
  object: "event",
  type: "checkout.session.completed",
  data: { object: { customer: "cus_1", subscription: "sub_1", metadata: { organizationId: "org-a" } } },
});

describe("POST /api/billing/webhook", () => {
  it("answers 5xx when processing a signed event fails", async () => {
    const signature = new Stripe("sk_test_dummy").webhooks.generateTestHeaderString({
      payload: body,
      secret: "whsec_crash_guard_test",
    });
    expect(await deliver(body, signature)).toBeGreaterThanOrEqual(500);
    expect(h.fail).toHaveBeenCalled();
  });

  it("keeps the 400 for a bad signature", async () => {
    expect(await deliver(body, "t=1,v1=00")).toBe(400);
  });
});

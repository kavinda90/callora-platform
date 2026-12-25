/** CAL-026 — Stripe waits 30 seconds for the webhook, so its reads are bounded. */
import { describe, it, expect, vi } from "vitest";
import { retrieveSubscription, retrieveInvoice } from "../services/stripe.js";

const retrieve = vi.hoisted(() => vi.fn(async () => ({})));
vi.mock("stripe", () => ({
  default: class {
    subscriptions = { retrieve };
    invoices = { retrieve };
  },
}));
vi.mock("@callora/shared", () => ({
  getSecret: async () => "sk_test_dummy",
  timeVendorCall: (_v: string, _o: string, fn: () => unknown) => fn(),
  logger: { error: vi.fn() },
}));

describe("the webhook's reads", () => {
  it.each([
    ["subscription", retrieveSubscription],
    ["invoice", retrieveInvoice],
  ])("a %s is read with a 10 second timeout and one retry", async (_name, read) => {
    await read("id_1");
    expect(retrieve).toHaveBeenLastCalledWith("id_1", {}, { timeout: 10_000, maxNetworkRetries: 1 });
  });
});

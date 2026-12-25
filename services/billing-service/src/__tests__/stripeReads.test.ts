/** CAL-026, CAL-071 — reads that someone is waiting for are bounded. */
import { describe, it, expect, vi } from "vitest";
import { retrieveSubscription, retrieveInvoice, listUnpaidInvoices } from "../services/stripe.js";

const retrieve = vi.hoisted(() => vi.fn(async () => ({})));
const list = vi.hoisted(() => vi.fn(async (..._args: unknown[]) => ({ data: [], has_more: false })));
vi.mock("stripe", () => ({
  default: class {
    subscriptions = { retrieve };
    invoices = { retrieve, list };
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

// CAL-071: the blocked screen's read. The frontend gives up after 15 seconds.
describe("the invoice list of GET /owed", () => {
  it("asks for open and uncollectible, each with a 5 second timeout and one retry", async () => {
    list.mockClear();
    await listUnpaidInvoices("cus_1");
    expect(list.mock.calls).toEqual(
      ["open", "uncollectible"].map((status) => [
        { customer: "cus_1", status, limit: 100 },
        { timeout: 5_000, maxNetworkRetries: 1 },
      ])
    );
  });
});

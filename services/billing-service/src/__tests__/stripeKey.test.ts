// CAL-073: one failed key read must not break billing until a restart.
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ getServiceSecret: vi.fn(), keys: [] as string[] }));
vi.mock("../config.js", () => ({ getServiceSecret: h.getServiceSecret }));
vi.mock("@callora/shared", async () => ({
  ...(await vi.importActual<object>("@callora/shared")),
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() },
  timeVendorCall: (_v: string, _o: string, fn: () => unknown) => fn(),
}));
vi.mock("stripe", () => ({
  default: class {
    constructor(key: string) {
      h.keys.push(key);
    }
  },
}));

beforeEach(() => {
  vi.resetModules();
  h.getServiceSecret.mockReset();
  h.keys.length = 0;
});
const load = async () => (await import("../services/stripe.js")).ensureStripe;

describe("ensureStripe", () => {
  it("works again after a failed read", async () => {
    const ensureStripe = await load();
    h.getServiceSecret.mockRejectedValueOnce(new Error("db down")).mockResolvedValue("key-1");
    await expect(ensureStripe()).rejects.toThrow("STRIPE_SECRET_KEY unavailable");
    await expect(ensureStripe()).resolves.toBeDefined();
  });

  it("works again after an empty key", async () => {
    const ensureStripe = await load();
    h.getServiceSecret.mockResolvedValueOnce("").mockResolvedValue("key-1");
    await expect(ensureStripe()).rejects.toThrow("STRIPE_SECRET_KEY unavailable");
    await expect(ensureStripe()).resolves.toBeDefined();
  });

  it("reuses the client while the key is the same, and follows a rotation", async () => {
    const ensureStripe = await load();
    h.getServiceSecret.mockResolvedValue("key-1");
    const first = await ensureStripe();
    expect(await ensureStripe()).toBe(first);
    h.getServiceSecret.mockResolvedValue("key-2");
    expect(await ensureStripe()).not.toBe(first);
    expect(h.keys).toEqual(["key-1", "key-2"]);
  });

  it("does not fall back to the old key when a later read fails", async () => {
    const ensureStripe = await load();
    h.getServiceSecret.mockResolvedValueOnce("key-1").mockRejectedValue(new Error("db down"));
    await ensureStripe();
    await expect(ensureStripe()).rejects.toThrow("STRIPE_SECRET_KEY unavailable");
  });
});

describe("publicStripeMessage", () => {
  it("keeps a card error, and hides any other Stripe text", async () => {
    const { publicStripeMessage } = await import("../services/stripe.js");
    expect(publicStripeMessage({ type: "StripeCardError", message: "Your card was declined." })).toBe("Your card was declined.");
    for (const err of [
      { type: "StripeAuthenticationError", message: "Invalid API Key provided: abcd****wxyz" },
      new Error("Stripe not configured: STRIPE_SECRET_KEY unavailable"),
      null,
      undefined,
    ]) expect(publicStripeMessage(err)).toBe("The payment provider could not process this request. Please try again.");
  });
});

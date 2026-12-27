/**
 * CAL-208: the demo page takes a refusal without an `explanation` for a lost
 * answer (`frontend/src/lib/explained.ts`), so every refusal of
 * `POST /api/demo/call` needs one, also the gateway's own two, which come first.
 */
import { describe, it, expect, vi } from "vitest";
import { spendCap } from "../middleware/spendCap.js";
import { rateLimitOrg } from "../middleware/rateLimitOrg.js";

async function refusal(middleware: ReturnType<typeof spendCap>, billingOrPlatform: unknown) {
  vi.stubGlobal("fetch", vi.fn(async () => billingOrPlatform));
  const req = { method: "POST", headers: { "x-organization-id": "org_a" } };
  const res = {
    statusCode: 200,
    body: undefined as unknown,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(body: unknown) {
      this.body = body;
      return this;
    },
    setHeader: () => undefined,
  };
  await middleware(req as never, res as never, vi.fn());
  vi.unstubAllGlobals();
  return res;
}

const capReached = () => ({ ok: false, status: 402, json: async () => ({ scope: "daily", capCents: 1 }) });
const tooMany = () => ({
  ok: true,
  status: 200,
  json: async () => ({ count: 11, limit: 10, remaining: -1, windowSeconds: 60 }),
});

describe("the gateway refuses a demo call", () => {
  it("control: at the spend cap with 402, over the call rate with 429", async () => {
    expect((await refusal(spendCap({ action: "call-trigger" }), capReached())).statusCode).toBe(402);
    expect((await refusal(rateLimitOrg({ bucket: "calls:minute" }), tooMany())).statusCode).toBe(429);
  });

  it("says why at the spend cap", async () => {
    const res = await refusal(spendCap({ action: "call-trigger" }), capReached());
    expect(res.body).toHaveProperty("explanation");
  });

  it("says why over the call rate", async () => {
    const res = await refusal(rateLimitOrg({ bucket: "calls:minute" }), tooMany());
    expect(res.body).toHaveProperty("explanation");
  });
});

/**
 * CAL-208: the demo page takes a refusal without an `explanation` for a lost
 * answer (`frontend/src/lib/explained.ts`), so every refusal of
 * `POST /api/demo/call` needs one, also the gateway's own two, which come first.
 */
import { describe, it, expect, vi } from "vitest";
import { spendCap } from "../middleware/spendCap.js";
import { callsMinuteLimiter, campaignsHourLimiter, rateLimitOrg } from "../middleware/rateLimitOrg.js";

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
    expect((await refusal(rateLimitOrg({ bucket: "calls_minute" }), tooMany())).statusCode).toBe(429);
  });

  it("says why at the spend cap", async () => {
    const res = await refusal(spendCap({ action: "call-trigger" }), capReached());
    expect(res.body).toHaveProperty("explanation");
  });

  it("says why over the call rate", async () => {
    const res = await refusal(rateLimitOrg({ bucket: "calls_minute" }), tooMany());
    expect(res.body).toHaveProperty("explanation");
  });
});

describe("the limits per organisation (CAL-197)", () => {
  async function run(limiter: typeof campaignsHourLimiter, method: string, path: string) {
    const fetched = vi.fn(async (_url: string) => ({ ok: true, json: async () => ({ count: 1, limit: 20, remaining: 19, windowSeconds: 3600 }) }));
    vi.stubGlobal("fetch", fetched);
    const next = vi.fn();
    await limiter({ method, path, headers: { "x-organization-id": "org_a" } } as never, { setHeader: () => undefined } as never, next);
    vi.unstubAllGlobals();
    expect(next).toHaveBeenCalledOnce();
    return fetched.mock.calls.map(([url]) => url.split("/rate-limit/")[1]);
  }

  it("ask platform-service by the names it knows", async () => {
    expect(await run(campaignsHourLimiter, "POST", "/")).toEqual(["org_a/campaigns_hour/increment"]);
    expect(await run(callsMinuteLimiter, "POST", "/call")).toEqual(["org_a/calls_minute/increment"]);
  });

  it("the hourly one counts new campaigns only", async () => {
    expect(await run(campaignsHourLimiter, "POST", "/c1/pause")).toEqual([]);
    expect(await run(campaignsHourLimiter, "GET", "/")).toEqual([]);
  });
});

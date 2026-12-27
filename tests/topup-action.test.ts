/**
 * CAL-091: what the Server Action makes of each answer of the billing route. It
 * decides whether the browser keeps its key (frontend/src/app/actions/billing.ts).
 * The frontend's packages aren't installed here, so they are stood in for.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { addCredits, getTopupScope } from "../frontend/src/app/actions/billing";

const h = vi.hoisted(() => ({ session: null as null | { user?: object } }));
vi.mock("next/navigation", () => ({ unstable_rethrow: () => undefined }));
vi.mock("next-auth", () => ({ getServerSession: async () => h.session }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/deadSession", () => ({ endSessionIfDead: async () => undefined }));
vi.mock("@/lib/topupKey", () => import("../frontend/src/lib/topupKey"));

const KEY = "11111111-1111-4111-8111-111111111111";
const ask = () => addCredits({ key: KEY, amountCents: 2500, firstTopUp: true });
const answer = (status: number, body: unknown) =>
  vi.stubGlobal("fetch", vi.fn(async () => new Response(typeof body === "string" ? body : JSON.stringify(body), { status })));

beforeEach(() => {
  h.session = { user: { id: "u1", organizationId: "org1", accessToken: "token" } };
});
afterEach(() => void vi.unstubAllGlobals());

describe("addCredits", () => {
  it("sends the key, the amount and firstTopUp", async () => {
    answer(200, { status: "succeeded" });
    await ask();
    const [url, init] = vi.mocked(fetch).mock.calls[0];
    expect(String(url)).toMatch(/\/billing\/credits\/topup$/);
    expect(JSON.parse(String(init?.body))).toEqual({ amountCents: 2500, key: KEY, firstTopUp: true });
  });

  it.each([
    [200, { status: "succeeded" }, { status: "succeeded", alreadyApplied: false }],
    [200, { status: "succeeded", alreadyApplied: true }, { status: "succeeded", alreadyApplied: true }],
    [202, { status: "pending", error: "wait" }, { status: "pending", error: "wait" }],
    [422, { status: "declined", error: "Your card was declined." }, { status: "declined", error: "Your card was declined." }],
    [422, { status: "expired", error: "old" }, { status: "expired", error: "old" }],
    [409, { error: "topup_amount_mismatch", explanation: "x" }, { status: "amount_mismatch", error: "x" }],
    [409, { error: "topup_unfinished", key: KEY, amountCents: 5000, explanation: "x" }, { status: "unfinished", key: KEY, amountCents: 5000, error: "x" }],
  ])("%i %j", async (status, body, result) => {
    answer(status, body);
    expect(await ask()).toEqual(result);
  });

  // None of these is final: each must keep the key.
  it.each([
    [200, {}, "unknown"],
    [200, "<html>", "unknown"],
    [422, { error: "something else" }, "refused"],
    [409, { error: "conflict" }, "unknown"],
    [409, { error: "topup_unfinished" }, "unknown"],
    [400, { error: "topup_key_required", explanation: "Reload the page and try again." }, "refused"],
    [401, { error: "no" }, "refused"],
    [402, { error: "Organization access blocked" }, "refused"],
    [403, { error: "Forbidden" }, "refused"],
    [429, { error: "slow down" }, "refused"],
    [500, { error: "boom" }, "unknown"],
    [502, "<html>bad gateway</html>", "unknown"],
    [504, "", "unknown"],
  ])("%i %j is %s", async (status, body, result) => {
    answer(status, body);
    expect((await ask()).status).toBe(result);
  });

  it("a request that never gets an answer is unknown, and doesn't throw", async () => {
    vi.stubGlobal("fetch", async () => {
      throw new Error("socket hang up");
    });
    const result = await ask();
    expect(result.status).toBe("unknown");
    expect(JSON.stringify(result)).not.toContain("socket hang up");
  });

  it("signed out: nothing is sent", async () => {
    h.session = null;
    vi.stubGlobal("fetch", vi.fn());
    expect((await ask()).status).toBe("refused");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("the stored key belongs to one organisation and user", async () => {
    expect(await getTopupScope()).toBe("org1:u1");
    h.session = null;
    expect(await getTopupScope()).toBeNull();
  });
});

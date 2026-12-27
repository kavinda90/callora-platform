/** CAL-188 — giving a cold email's reservation back to billing. */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { assertColdEmailSpendCap, releaseColdEmailSpend, COLD_EMAIL_COST_CENTS } from "../lib/coldEmailBilling.js";

vi.mock("@callora/shared", () => ({
  logger: { warn: vi.fn() },
  internalHeaders: () => ({ "x-internal-token": "t" }),
}));

const fetchMock = vi.fn<(url: string, init: RequestInit) => Promise<Response>>();
beforeEach(() => {
  fetchMock.mockReset().mockResolvedValue(Response.json({ ok: true }));
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

describe("releaseColdEmailSpend", () => {
  it("gives back exactly what was reserved, with the time before it was", async () => {
    const before = Date.now();
    const cap = await assertColdEmailSpendCap("a");
    await releaseColdEmailSpend("a", cap);

    const [reserve, release] = fetchMock.mock.calls;
    expect(release[0]).toMatch(/\/internal\/spend-cap\/release$/);
    expect(release[1].headers).toEqual(reserve[1].headers);
    const body = JSON.parse(String(release[1].body));
    expect(body).toEqual({ orgId: "a", costCents: COLD_EMAIL_COST_CENTS, reservedAt: cap.reservedAt!.toISOString() });
    expect(Date.parse(body.reservedAt)).toBeGreaterThanOrEqual(before);
  });

  it("does nothing for a refused reservation", async () => {
    fetchMock.mockResolvedValueOnce(Response.json({ scope: "daily" }, { status: 402 }));
    await releaseColdEmailSpend("a", await assertColdEmailSpendCap("a"));
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("tries once and never throws", async () => {
    const cap = { ok: true, reservedAt: new Date() };
    fetchMock.mockRejectedValueOnce(new Error("down"));
    await releaseColdEmailSpend("a", cap);
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 500 }));
    await releaseColdEmailSpend("a", cap);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

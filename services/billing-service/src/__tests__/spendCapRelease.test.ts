/** CAL-188 — POST /internal/spend-cap/release takes only small, recent amounts. */
import { describe, it, expect, vi, beforeAll, beforeEach, afterAll } from "vitest";
import express from "express";
import type { AddressInfo } from "node:net";
import router from "../routes/internal.js";

const h = vi.hoisted(() => ({ release: vi.fn() }));
vi.mock("@callora/shared", () => ({ prisma: {} }));
vi.mock("../services/stripe.js", () => ({}));
vi.mock("../spendCap.js", () => ({
  assertSpendCap: vi.fn(),
  peekSpendCap: vi.fn(),
  releaseSpendCap: h.release,
  SpendCapExceededError: class extends Error {},
}));

const server = express().use(express.json(), router).listen(0, "127.0.0.1");
beforeAll(async () => {
  if (!server.listening) await new Promise((resolve) => server.once("listening", resolve));
});
afterAll(() => void server.close());
beforeEach(() => void h.release.mockReset().mockResolvedValue(undefined));

const post = (body: unknown) =>
  fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/spend-cap/release`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
const valid = () => ({ orgId: "org_a", costCents: 1, reservedAt: new Date() });

describe("POST /spend-cap/release", () => {
  it("gives back once", async () => {
    const body = valid();
    expect((await post(body)).status).toBe(200);
    expect(h.release.mock.calls).toEqual([["org_a", 1, body.reservedAt]]);
  });

  it.each([
    ["no organisation", { orgId: "" }],
    ["zero", { costCents: 0 }],
    ["a negative amount", { costCents: -5 }],
    ["part of a cent", { costCents: 0.5 }],
    ["a large amount", { costCents: 101 }],
    ["an old reservation", { reservedAt: new Date(Date.now() - 2 * 3_600_000) }],
    ["one from the future", { reservedAt: new Date(Date.now() + 2 * 3_600_000) }],
    ["no time", { reservedAt: undefined }],
    ["an empty time", { reservedAt: null }],
  ])("refuses %s", async (_label, change) => {
    expect((await post({ ...valid(), ...change })).status).toBe(400);
    expect(h.release).not.toHaveBeenCalled();
  });

  it("a failure answers 500 without the database's text", async () => {
    h.release.mockRejectedValueOnce(new Error("private text"));
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const res = await post(valid());
    expect(res.status).toBe(500);
    expect(await res.text()).not.toContain("private");
    expect(JSON.stringify(log.mock.calls)).not.toContain("private");
    log.mockRestore();
  });
});

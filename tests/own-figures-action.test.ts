/**
 * CAL-199: the phone number and the spending limits on the settings page come through
 * the gateway with the customer's own login, never from an internal route.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getAssignedNumber } from "../frontend/src/app/actions/phone-number";
import { getSpendCap } from "../frontend/src/app/actions/spend-cap";

const ROOT = resolve(__dirname, "..");
const h = vi.hoisted(() => ({ session: null as null | { user?: object }, dead: false }));
vi.mock("next/navigation", () => ({
  unstable_rethrow: (err: unknown) => {
    if (err instanceof Error && err.message === "NEXT_REDIRECT") throw err;
  },
}));
vi.mock("next-auth", () => ({ getServerSession: async () => h.session }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/deadSession", () => ({
  endSessionIfDead: async () => {
    if (h.dead) throw new Error("NEXT_REDIRECT");
  },
}));
vi.mock("@/lib/tenantApi", () => import("../frontend/src/lib/tenantApi"));

const answer = (status: number, body: unknown) =>
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(body), { status })));
const CAPS = { dailyCapCents: 1, currentDayCents: 2, monthlyCapCents: 3, currentMonthCents: 4, trial: false };

beforeEach(() => {
  h.session = { user: { organizationId: "org1", accessToken: "token" } };
  h.dead = false;
});
afterEach(() => void vi.unstubAllGlobals());

describe.each([
  ["the number", getAssignedNumber, /\/call-config\/number$/, { e164: "+14155550100" }],
  ["the limits", getSpendCap, /\/billing\/spend-cap$/, CAPS],
] as const)("%s", (_name, read, path, body) => {
  it("is asked for with the customer's login, and nothing names the organisation", async () => {
    answer(200, body);
    expect(await read()).toEqual(body);
    const [url, init] = vi.mocked(fetch).mock.calls[0];
    expect(String(url)).toMatch(path);
    expect(String(url)).not.toMatch(/internal|org1/);
    expect(init?.headers).toEqual({ Authorization: "Bearer token" });
    expect(init?.cache).toBe("no-store");
  });

  it("is null when signed out, refused or unreachable", async () => {
    answer(500, {});
    expect(await read()).toBeNull();
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new Error("down"))));
    expect(await read()).toBeNull();
    h.session = null;
    answer(200, body);
    expect(await read()).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("a session that has ended goes to the sign-in page", async () => {
    answer(401, {});
    h.dead = true;
    await expect(read()).rejects.toThrow("NEXT_REDIRECT");
  });
});

it("a customer without a number of their own isn't the same as an error", async () => {
  answer(200, { e164: null });
  expect(await getAssignedNumber()).toEqual({ e164: null });
});

it("the helper that holds the login is used by server actions only", () => {
  const users = execFileSync("git", ["grep", "-lE", "lib/tenantApi|/tenantApi\"", "--", "frontend/src"], { cwd: ROOT, encoding: "utf8" });
  const files = users.trim().split("\n");
  expect(files.length).toBeGreaterThan(1);
  for (const file of files) expect(readFileSync(resolve(ROOT, file), "utf8"), file).toMatch(/^"use server";/);
});

it("nothing in the frontend uses an internal route or its token", () => {
  let found = "";
  try {
    found = execFileSync("git", ["grep", "-nE", "/internal/|x-internal-token|INTERNAL_SERVICE_TOKEN", "--", "frontend/src"], {
      cwd: ROOT, encoding: "utf8",
    });
  } catch (err) {
    // 1: nothing found.
    expect((err as { status?: number }).status).toBe(1);
  }
  expect(found).toBe("");
});

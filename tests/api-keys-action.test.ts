/** CAL-267: the API keys page asks auth-service's real routes, and shows why something failed. */
import { readFileSync } from "node:fs";
import { beforeEach, expect, it, vi } from "vitest";

const { fetchWithAuth, ApiError } = vi.hoisted(() => ({
  fetchWithAuth: vi.fn(),
  ApiError: class extends Error {
    constructor(message: string, readonly explanation?: string, readonly status?: number) {
      super(message);
    }
  },
}));
vi.mock("@/lib/api", () => ({ fetchWithAuth, ApiError }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/navigation", () => ({ unstable_rethrow: () => undefined }));

import { createPublicApiKey, listPublicApiKeys, revokePublicApiKey } from "../frontend/src/app/actions/api-keys";

beforeEach(() => void fetchWithAuth.mockReset());

it("every request has a route in auth-service", async () => {
  fetchWithAuth.mockResolvedValue({ prefix: "cal_1234" });
  await listPublicApiKeys();
  await createPublicApiKey({ name: "x" });
  await revokePublicApiKey("k1");
  const asked = fetchWithAuth.mock.calls.map(([path, init]) => `${init?.method ?? "GET"} ${path}`);
  expect(asked).toEqual(["GET /developer/keys", "POST /developer/keys", "DELETE /developer/keys/k1"]);
  const routes = readFileSync("services/auth-service/src/routes/developerKeys.ts", "utf8");
  for (const route of [/router\.get\("\/keys"/, /router\.post\(\s*"\/keys"/, /router\.delete\(\s*"\/keys\/:id"/]) expect(routes).toMatch(route);
});

it("a new key can be shown in the list at once", async () => {
  fetchWithAuth.mockResolvedValue({ id: "k1", prefix: "cal_1234", key: "cal_1234rest" });
  expect(await createPublicApiKey({ name: "x" })).toMatchObject({ created: { key: "cal_1234rest", maskedKey: "cal_1234…", revokedAt: null } });
});

it("failures are returned, without the error's own text", async () => {
  fetchWithAuth.mockRejectedValue(new ApiError("Forbidden", undefined, 403));
  expect(await createPublicApiKey({ name: "x" })).toEqual({ error: expect.stringContaining("Only an admin") });
  fetchWithAuth.mockRejectedValue(new ApiError("X", "Not while signed in as this customer.", 403));
  expect(await createPublicApiKey({ name: "x" })).toEqual({ error: "Not while signed in as this customer." });
  fetchWithAuth.mockRejectedValue(new ApiError("not_found", undefined, 404));
  expect(await revokePublicApiKey("k1")).toEqual({});
  fetchWithAuth.mockRejectedValue(new Error("INTERNAL ADDRESS"));
  const answer = await revokePublicApiKey("k1");
  expect(answer.error).toContain("may still work");
  expect(answer.error).not.toContain("INTERNAL");
});

/** CAL-195: while a demo call runs, "too many requests" means ask again, not stop. */
import { expect, it, vi } from "vitest";

const { fetchWithAuth, ApiError } = vi.hoisted(() => ({
  fetchWithAuth: vi.fn(),
  ApiError: class extends Error {
    constructor(message: string, readonly explanation?: string, readonly status?: number) {
      super(message);
    }
  },
}));
vi.mock("@/lib/api", () => ({ fetchWithAuth, ApiError }));
vi.mock("@/lib/explained", () => ({
  explained: async (request: Promise<unknown>) =>
    request.catch((err: { explanation?: string }) => {
      if (err.explanation) return { explanation: err.explanation };
      throw err;
    }),
}));

import { getDemoCall } from "../frontend/src/app/actions/demo";

it("passes on the state, explains a refusal, and throws when asked too often", async () => {
  fetchWithAuth.mockResolvedValueOnce({ state: "IN_PROGRESS" });
  expect(await getDemoCall("x")).toEqual({ state: "IN_PROGRESS" });
  fetchWithAuth.mockRejectedValueOnce(new ApiError("Payment required", "An invoice is unpaid.", 402));
  expect(await getDemoCall("x")).toEqual({ explanation: "An invoice is unpaid." });
  fetchWithAuth.mockRejectedValueOnce(new ApiError("RATE_LIMITED", "Too many requests.", 429));
  await expect(getDemoCall("x")).rejects.toThrow("RATE_LIMITED");
});

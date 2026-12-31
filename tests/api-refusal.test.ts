/** CAL-195: `fetchWithAuth` gives a refusal the standard text only if the API gave none. */
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

vi.mock("next-auth", () => ({ getServerSession: async () => null }));
vi.mock("../frontend/src/lib/auth", () => ({ authOptions: {} }));
vi.mock("../frontend/src/lib/deadSession", () => ({ isDeadSession: () => false, endDeadSession: async () => undefined }));

let answer: [number, object] = [200, {}];
const server = http.createServer((_req, res) => void res.writeHead(answer[0]).end(JSON.stringify(answer[1])));
let fetchWithAuth: (path: string) => Promise<unknown>;

beforeAll(async () => {
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  vi.stubEnv("API_URL", `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`);
  ({ fetchWithAuth } = await import("../frontend/src/lib/api"));
});
afterAll(() => {
  vi.unstubAllEnvs();
  server.close();
});

it.each<[number, object, unknown]>([
  [429, { error: "RATE_LIMITED" }, expect.stringMatching(/wait a minute/)],
  [429, { error: "RATE_LIMITED", message: "Own text" }, "Own text"],
  [402, { error: "Payment required", status: "PAST_DUE", explanation: "Own text" }, "Own text"],
  [500, { error: "x" }, undefined],
])("%i %j", async (status, body, explanation) => {
  answer = [status, body];
  const err = await fetchWithAuth("/x").then(() => null, (e) => e);
  expect([err.status, err.explanation]).toEqual([status, explanation]);
});

it("no answer: a fixed sentence, and no internal address (CAL-022)", async () => {
  const log = vi.spyOn(console, "error").mockReturnValue(undefined);
  await new Promise((ok) => server.close(ok));
  await expect(fetchWithAuth("/x")).rejects.toThrow(/^Callora didn't answer\. Please try again in a moment\.$/);
  expect(log.mock.calls).toEqual([["[api] no answer:", "ECONNREFUSED"]]);
});

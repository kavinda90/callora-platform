// CAL-073: the Vapi key is read for each request, and never leaves the client in an error.
import { inspect } from "node:util";
import { beforeEach, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ getServiceSecret: vi.fn(), post: vi.fn(), get: vi.fn(), delete: vi.fn() }));
vi.mock("../config.js", () => ({ getServiceSecret: h.getServiceSecret }));
vi.mock("axios", () => ({ default: { post: h.post, get: h.get, delete: h.delete } }));
vi.mock("@callora/shared", async () => ({
  ...(await vi.importActual<object>("@callora/shared")),
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() },
  setCircuitBreakerState: () => undefined,
  giveUp: new AbortController().signal,
  timeVendorCall: (_v: string, _o: string, fn: () => unknown) => fn(),
  withSpan: (...a: unknown[]) => (a[a.length - 1] as () => unknown)(),
}));

import { createCall, findNumber, getCall, importNumber, releaseNumber } from "../services/vapiClient.js";

beforeEach(() => void vi.clearAllMocks());

const twilio = { accountSid: "AC1", apiKey: "SK1", apiSecret: "fake-twilio-secret" };
const importOne = () => importNumber({ e164: "+15550001111", name: "Test", twilio });

it("uses a rotated key, and recovers after a failed read", async () => {
  h.post.mockResolvedValue({ data: { id: "n1", number: "+15550001111" } });
  h.getServiceSecret.mockResolvedValueOnce("key-1");
  await importOne();
  h.getServiceSecret.mockRejectedValueOnce(new Error("db down"));
  await expect(importOne()).rejects.toThrow("db down");
  h.getServiceSecret.mockResolvedValueOnce("key-2");
  await importOne();
  expect(h.post.mock.calls.map((c) => c[2].headers.Authorization)).toEqual(["Bearer key-1", "Bearer key-2"]);
});

const input = { phoneNumberId: "p", maxDurationSeconds: 60, toNumber: "+15550001111", customerName: "A", firstMessage: "Hi", systemPrompt: "x" };
it.each([
  ["importNumber", importOne],
  ["findNumber", () => findNumber("+15550001111")],
  ["releaseNumber", () => releaseNumber("n1")],
  ["createCall", () => createCall(input)],
  ["getCall", () => getCall("c1")],
])("%s fails without the key anywhere in the error", async (_name, run) => {
  h.getServiceSecret.mockResolvedValue("fake-vapi-key-123");
  const axiosError = Object.assign(new Error("Request failed with status code 500"), {
    code: "ERR_BAD_RESPONSE",
    config: { headers: { Authorization: "Bearer fake-vapi-key-123" } },
    response: { status: 500 },
  });
  for (const m of [h.post, h.get, h.delete]) m.mockRejectedValue(axiosError);
  const err = await run().then(() => null, (e: unknown) => e);
  expect(err).toMatchObject({ name: "VapiError", httpStatus: 500, code: "ERR_BAD_RESPONSE", message: "Request failed with status code 500" });
  expect(inspect(err, { depth: 10, showHidden: true })).not.toContain("fake-vapi-key-123");
});

/** CAL-113 — GoHighLevel's error text is never stored, shown or logged. */
import { describe, it, expect, vi, beforeEach, afterAll } from "vitest";
import { errorCode, exchangeCodeForTokens, getContact, postContactNote } from "../services/ghlClient.js";

const h = vi.hoisted(() => ({
  update: vi.fn(async (..._args: unknown[]) => ({})),
  warn: vi.fn(),
}));
vi.mock("@callora/shared", () => ({
  prisma: {
    ghlConnection: {
      findUnique: async () => ({ id: "c1", accessToken: "t", refreshToken: "r", status: "ACTIVE", tokenExpiresAt: new Date(Date.now() + 3_600_000) }),
      update: h.update,
    },
  },
  logger: { warn: h.warn, info: vi.fn(), error: vi.fn() },
  getSecret: async () => "secret",
}));

const MARKER = "MARKER vendor text";
let status = 403;
vi.stubGlobal("fetch", async () => new Response(MARKER, { status }));
afterAll(() => vi.unstubAllGlobals());
beforeEach(() => {
  h.update.mockClear();
  h.warn.mockClear();
  status = 403;
});

describe("GoHighLevel errors", () => {
  it("name only the action and the status", async () => {
    await expect(postContactNote({ connectionId: "c1", contactId: "p1", body: "note" })).rejects.toThrow(/^ghl_post_note_403$/);
    await expect(exchangeCodeForTokens("code")).rejects.toThrow(/^ghl_token_exchange_403$/);
  });

  it("an outage while renewing the token doesn't ask for that", async () => {
    vi.stubGlobal("fetch", async (url: string) =>
      new Response(MARKER, { status: String(url).includes("token") ? 503 : 401 }),
    );
    await getContact("c1", "p1").catch(() => undefined);
    vi.stubGlobal("fetch", async () => new Response(MARKER, { status }));
    expect(h.warn).toHaveBeenCalled();
    expect(h.update).not.toHaveBeenCalled();
  });

  it("a refused token asks the customer to connect again", async () => {
    status = 401;
    await getContact("c1", "p1").catch(() => undefined);
    expect(h.update).toHaveBeenCalledWith({
      where: { id: "c1" },
      data: { status: "ERROR", errorMessage: expect.stringContaining("connect it again") },
    });
    expect(JSON.stringify([h.update.mock.calls, h.warn.mock.calls])).not.toContain(MARKER);
  });

  it.each([
    [new Error("ghl_get_opp_500"), "ghl_get_opp_500"],
    [new Error("google_create:403"), "google_create:403"],
    [new Error(MARKER), "request_failed"],
    [new Error("google_create:403:more"), "request_failed"],
    [new Error("ghl_get_opp_500\nmore"), "request_failed"],
    ["text", "request_failed"],
    [undefined, "request_failed"],
  ])("errorCode(%s)", (err, code) => expect(errorCode(err)).toBe(code));
});

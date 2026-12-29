/** CAL-113 — GoHighLevel's error text is never stored, shown or logged. */
import { describe, it, expect, vi, beforeEach, afterAll } from "vitest";
import { openToken, sealToken } from "@callora/shared";
import { errorCode, exchangeCodeForTokens, getContact, postContactNote } from "../services/ghlClient.js";

const h = vi.hoisted(() => ({
  update: vi.fn(async (..._args: unknown[]) => ({})),
  updateMany: vi.fn(async (..._args: unknown[]) => ({ count: 1 })),
  keys: { accessToken: "t", refreshToken: "r" },
  warn: vi.fn(),
}));
process.env.SECRETS_ENCRYPTION_KEY = "ab".repeat(32);
vi.mock("@callora/shared", async () => ({
  ...(await vi.importActual<object>("@callora/shared")),
  prisma: {
    ghlConnection: {
      findUnique: async () => ({ id: "c1", ...h.keys, status: "ACTIVE", tokenExpiresAt: new Date(Date.now() + 3_600_000) }),
      update: h.update,
      updateMany: h.updateMany,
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

it("the keys are stored encrypted and opened only to be sent (CAL-083)", async () => {
  h.keys = { accessToken: sealToken("ACCESS"), refreshToken: sealToken("REFRESH") };
  const sent: string[] = [];
  vi.stubGlobal("fetch", async (url: string, init: { headers: Record<string, string>; body: unknown }) => {
    if (String(url).includes("/oauth/token")) {
      sent.push(String(new URLSearchParams(String(init.body)).get("refresh_token")));
      return Response.json({ access_token: "NEW", refresh_token: "NEXT", expires_in: 3600 });
    }
    sent.push(init.headers.Authorization);
    return new Response("{}", { status: init.headers.Authorization === "Bearer NEW" ? 200 : 401 });
  });
  await getContact("c1", "p1").catch(() => undefined);
  expect(sent).toEqual(["Bearer ACCESS", "REFRESH", "Bearer NEW"]);
  const { data } = h.updateMany.mock.calls[0][0] as { data: { accessToken: string; refreshToken: string } };
  expect(JSON.stringify(data)).not.toMatch(/NEW|NEXT/);
  expect([openToken(data.accessToken), openToken(data.refreshToken)]).toEqual(["NEW", "NEXT"]);
});

it("a key that can't be read asks the customer to connect again; a wrong setting doesn't (CAL-083)", async () => {
  const fetched = vi.fn();
  vi.stubGlobal("fetch", fetched);
  h.keys = { accessToken: "enc:v1:AAAA", refreshToken: "enc:v1:AAAA" };
  h.updateMany.mockClear();
  vi.stubEnv("SECRETS_ENCRYPTION_KEY", "tooshort");
  await expect(postContactNote({ connectionId: "c1", contactId: "p1", body: "n" })).rejects.toThrow("encryption_setting_invalid");
  vi.unstubAllEnvs();
  expect(h.updateMany).not.toHaveBeenCalled();
  await expect(postContactNote({ connectionId: "c1", contactId: "p1", body: "n" })).rejects.toThrow("connection_key_unreadable");
  expect(h.updateMany).toHaveBeenCalledWith({
    where: { id: "c1", accessToken: "enc:v1:AAAA", status: "ACTIVE" },
    data: { status: "ERROR", errorMessage: expect.stringContaining("connect it again") },
  });
  expect(fetched).not.toHaveBeenCalled();
});

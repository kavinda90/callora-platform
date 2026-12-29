/** CAL-113 — Google's and Microsoft's error text is never stored, shown or logged. */
import { describe, it, expect, vi, beforeEach, afterAll, afterEach } from "vitest";
import { openToken, sealToken } from "@callora/shared";
import { exchangeCodeForTokens, listBusyForOrg, syncBookingToProvider } from "../services/calendarSync.js";

const h = vi.hoisted(() => ({
  update: vi.fn(async (..._args: unknown[]) => ({})),
  updateMany: vi.fn(async (..._args: unknown[]) => ({ count: 1 })),
  warn: vi.fn(),
  conn: { id: "c1", provider: "GOOGLE", calendarId: "primary", accessToken: "t", refreshToken: "r", tokenExpiresAt: null, status: "ACTIVE" },
}));
vi.mock("@callora/shared", async () => ({
  ...(await vi.importActual<object>("@callora/shared")),
  prisma: {
    calendarConnection: { findUnique: async () => h.conn, findFirst: async () => h.conn, findMany: async () => [h.conn], update: h.update, updateMany: h.updateMany },
    calendarBooking: { update: h.update },
  },
  logger: { warn: h.warn, info: vi.fn(), error: vi.fn() },
}));
process.env.SECRETS_ENCRYPTION_KEY = "ab".repeat(32);
vi.mock("../config.js", () => ({ getServiceSecret: async () => "secret" }));

const MARKER = "MARKER vendor text";
let status = 403;
vi.stubGlobal("fetch", async () => new Response(MARKER, { status }));
afterAll(() => vi.unstubAllGlobals());
const written = () => JSON.stringify([h.update.mock.calls, h.warn.mock.calls]);
const book = () =>
  syncBookingToProvider({ organizationId: "a", bookingId: "b1", startAt: new Date(0), endAt: new Date(1), summary: "s" });

beforeEach(() => {
  h.update.mockReset().mockResolvedValue({});
  h.warn.mockReset();
  status = 403;
});

describe.each(["GOOGLE", "OUTLOOK"])("%s", (provider) => {
  beforeEach(() => void (h.conn.provider = provider));
  const vendor = provider.toLowerCase();

  it("a refused booking keeps only our code", async () => {
    await expect(book()).rejects.toThrow(`${vendor}_create:403`);
    expect(written()).toContain(`${vendor}_create:403`);
    expect(written()).not.toContain(MARKER);
  });

  it("an outage while renewing the token doesn't ask for that", async () => {
    vi.stubGlobal("fetch", async (url: string) =>
      new Response(MARKER, { status: String(url).includes("token") ? 503 : 401 }),
    );
    await listBusyForOrg("a", new Date(0), new Date(1));
    vi.stubGlobal("fetch", async () => new Response(MARKER, { status }));
    expect(h.warn).toHaveBeenCalled();
    expect(h.update).not.toHaveBeenCalled();
  });

  it("a refused token asks the customer to connect again", async () => {
    status = 401;
    await listBusyForOrg("a", new Date(0), new Date(1));
    expect(h.update).toHaveBeenCalledWith({
      where: { id: "c1" },
      data: { status: "ERROR", errorMessage: expect.stringContaining("connect it again") },
    });
    expect(written()).not.toContain(MARKER);
  });

  it("a refused login names only the status", async () => {
    await expect(exchangeCodeForTokens(provider as "GOOGLE", "code")).rejects.toThrow(
      new RegExp(`^${vendor}_token_exchange_failed:403$`),
    );
  });
});

it("another error's text isn't kept either", async () => {
  h.update.mockRejectedValueOnce(new Error(MARKER));
  h.conn.provider = "GOOGLE";
  vi.stubGlobal("fetch", async () => Response.json({ id: "e1" }));
  await expect(book()).rejects.toThrow();
  expect(h.update).toHaveBeenLastCalledWith({ where: { id: "b1" }, data: { syncStatus: "ERROR", syncError: "request_failed" } });
});

describe("the keys of a connection (CAL-083)", () => {
  const plain = { ...h.conn };
  afterEach(() => void Object.assign(h.conn, plain));

  it.each([
    ["encrypted", sealToken("ACCESS"), sealToken("REFRESH")],
    ["from before", "ACCESS", "REFRESH"],
  ])("%s ones are used, and renewed ones are stored encrypted", async (_name, accessToken, refreshToken) => {
    Object.assign(h.conn, { provider: "GOOGLE", accessToken, refreshToken });
    const sent: string[] = [];
    vi.stubGlobal("fetch", async (url: string, init: { headers: Record<string, string>; body: unknown }) => {
      if (String(url).includes("/token")) {
        sent.push(String(new URLSearchParams(String(init.body)).get("refresh_token")));
        return Response.json({ access_token: "NEW", expires_in: 3600 });
      }
      sent.push(init.headers.Authorization);
      return init.headers.Authorization === "Bearer NEW" ? Response.json({}) : new Response("", { status: 401 });
    });
    await listBusyForOrg("a", new Date(0), new Date(1));
    expect(sent).toEqual(["Bearer ACCESS", "REFRESH", "Bearer NEW"]);
    const { data } = h.update.mock.calls[0][0] as { data: { accessToken: string; refreshToken: string } };
    expect(JSON.stringify(data)).not.toMatch(/NEW|REFRESH/);
    expect([openToken(data.accessToken), openToken(data.refreshToken)]).toEqual(["NEW", "REFRESH"]);
  });

  it("one that can't be read is never sent, and the log names only our code", async () => {
    const fetched = vi.fn();
    vi.stubGlobal("fetch", fetched);
    Object.assign(h.conn, { accessToken: "enc:v1:AAAA" });
    await listBusyForOrg("a", new Date(0), new Date(1));
    expect(fetched).not.toHaveBeenCalled();
    expect(h.warn.mock.calls[0][0]).toEqual({ err: "connection_key_unreadable", conn: "c1" });
    expect(h.updateMany).toHaveBeenCalledWith({
      where: { id: "c1", accessToken: "enc:v1:AAAA", status: "ACTIVE" },
      data: { status: "ERROR", errorMessage: expect.stringContaining("connect it again") },
    });
  });

  it.each(["", "tooshort"])("with the setting %j nothing is renewed and nobody has to connect again", async (setting) => {
    h.updateMany.mockClear();
    const sealed = sealToken("ACCESS");
    vi.stubEnv("SECRETS_ENCRYPTION_KEY", setting);
    const asked: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => (asked.push(String(url)), new Response("", { status: 401 })));
    await listBusyForOrg("a", new Date(0), new Date(1));
    Object.assign(h.conn, { accessToken: sealed });
    await listBusyForOrg("a", new Date(0), new Date(1));
    vi.unstubAllEnvs();
    expect(asked.filter((url) => url.includes("token"))).toEqual([]);
    expect([h.update.mock.calls, h.updateMany.mock.calls]).toEqual([[], []]);
  });
});

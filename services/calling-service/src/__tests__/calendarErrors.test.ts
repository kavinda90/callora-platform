/** CAL-113 — Google's and Microsoft's error text is never stored, shown or logged. */
import { describe, it, expect, vi, beforeEach, afterAll } from "vitest";
import { exchangeCodeForTokens, listBusyForOrg, syncBookingToProvider } from "../services/calendarSync.js";

const h = vi.hoisted(() => ({
  update: vi.fn(async (..._args: unknown[]) => ({})),
  warn: vi.fn(),
  conn: { id: "c1", provider: "GOOGLE", calendarId: "primary", accessToken: "t", refreshToken: "r", tokenExpiresAt: null, status: "ACTIVE" },
}));
vi.mock("@callora/shared", async () => ({
  ...(await vi.importActual<object>("@callora/shared")),
  prisma: {
    calendarConnection: { findUnique: async () => h.conn, findFirst: async () => h.conn, findMany: async () => [h.conn], update: h.update },
    calendarBooking: { update: h.update },
  },
  logger: { warn: h.warn, info: vi.fn(), error: vi.fn() },
}));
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

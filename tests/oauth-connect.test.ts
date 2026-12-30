/** CAL-084: a connection to GoHighLevel or a calendar is finished in the browser that started it. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CONNECT_COOKIES, finishConnection, startConnection } from "../shared/src/oauthConnect";
import { keepConnectKey } from "../frontend/src/lib/connectKey";
import { startGhlConnect } from "../frontend/src/app/actions/ghl";
import { startCalendarConnect } from "../frontend/src/app/actions/call-config";

const jar = vi.hoisted(() => ({ set: vi.fn() }));
const api = vi.hoisted(() => ({ fetchWithAuth: vi.fn() }));
vi.mock("next/cache", () => ({ revalidatePath: () => undefined }));
vi.mock("@/lib/api", () => api);
vi.mock("@/lib/explained", () => ({ explained: () => undefined }));
vi.mock("@/lib/connectKey", () => import("../frontend/src/lib/connectKey"));
vi.mock("next/headers", () => ({ cookies: async () => jar }));

beforeEach(() => {
  jar.set.mockReset();
  vi.stubEnv("NEXTAUTH_SECRET", "test-secret-of-the-state");
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

const cookieOf = (kind: "ghl" | "calendar", key: string) => `${CONNECT_COOKIES[kind].name}=${key}`;

describe.each([["ghl", 15], ["calendar", 10]] as const)("%s", (kind, minutes) => {
  const start = () => startConnection(kind, { organizationId: "org-a", userId: "u" }, "OUTLOOK");

  it("the browser that started gets its organisation and provider back", () => {
    const { state, browserKey } = start();
    expect(finishConnection(kind, state, `x=1; ${cookieOf(kind, browserKey)}`)).toEqual({ organizationId: "org-a", userId: "u", provider: "OUTLOOK" });
  });

  it("an operator who started it is named, for the audit log (CAL-308)", () => {
    const operator = { organizationId: "org-a", userId: "u", impersonatedBy: "op-1" };
    const { state, browserKey } = startConnection(kind, operator);
    expect(finishConnection(kind, state, cookieOf(kind, browserKey))).toEqual(operator);
  });

  it("any other browser is refused, also one that started its own connection", () => {
    const { state } = start();
    for (const cookie of [undefined, "", cookieOf(kind, ""), cookieOf(kind, start().browserKey)]) {
      expect(finishConnection(kind, state, cookie)).toBe("other_browser");
    }
  });

  it("the link doesn't hold the key", () => {
    const { state, browserKey } = start();
    const body = Buffer.from(state.split(".")[0], "base64url").toString();
    expect(state + body).not.toContain(browserKey);
    expect(start().browserKey).not.toBe(browserKey);
    expect(browserKey).toHaveLength(43);
  });

  it("it ends after its minutes", () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-28T00:00:00Z") });
    const { state, browserKey } = start();
    vi.setSystemTime(Date.now() + minutes * 60_000);
    expect(finishConnection(kind, state, cookieOf(kind, browserKey))).toMatchObject({ organizationId: "org-a" });
    vi.setSystemTime(Date.now() + 1);
    expect(finishConnection(kind, state, cookieOf(kind, browserKey))).toBe("invalid");
  });

  it("a changed one, one for the other product and one without a secret are invalid", () => {
    const other = kind === "ghl" ? "calendar" : "ghl";
    const { state, browserKey } = start();
    const [body, signature] = state.split(".");
    const changed = Buffer.from(Buffer.from(body, "base64url").toString().replace("org-a", "org-b")).toString("base64url");
    for (const bad of ["", ".", body, `${body}.`, `${changed}.${signature}`, `${body}.${signature}x`]) {
      expect(finishConnection(kind, bad, cookieOf(kind, browserKey))).toBe("invalid");
    }
    expect(finishConnection(other, state, cookieOf(other, browserKey))).toBe("invalid");
    vi.stubEnv("NEXTAUTH_SECRET", "");
    expect(finishConnection(kind, state, cookieOf(kind, browserKey))).toBe("invalid");
    expect(start).toThrow("NEXTAUTH_SECRET");
  });

  it("the page keeps the key where scripts and other requests don't get it", async () => {
    vi.stubEnv("NEXTAUTH_URL", "https://app.callora.test");
    expect(await keepConnectKey(kind, { authorizeUrl: "https://vendor.test", browserKey: "k" })).toEqual({ authorizeUrl: "https://vendor.test" });
    const { name, path } = CONNECT_COOKIES[kind];
    expect(jar.set.mock.calls).toEqual([[name, "k", { path, httpOnly: true, sameSite: "lax", secure: true, maxAge: 900 }]]);
    vi.stubEnv("NEXTAUTH_URL", "http://localhost:3000");
    await keepConnectKey(kind, { authorizeUrl: "https://vendor.test", browserKey: "k" });
    expect(jar.set.mock.calls[1][2]).toMatchObject({ secure: false });
  });
});

it.each([
  ["ghl", () => startGhlConnect(), "/ghl/connect"],
  ["calendar", () => startCalendarConnect("OUTLOOK"), "/call-config/calendar/connect"],
] as const)("the page's action for %s keeps the key and gives the page only the address", async (kind, start, path) => {
  api.fetchWithAuth.mockReset().mockResolvedValue({ authorizeUrl: "https://vendor.test", browserKey: "k" });
  expect(await start()).toEqual({ authorizeUrl: "https://vendor.test" });
  expect(api.fetchWithAuth.mock.calls[0][0]).toBe(path);
  expect(jar.set.mock.calls).toEqual([[CONNECT_COOKIES[kind].name, "k", expect.objectContaining({ httpOnly: true })]]);
});

it("without an address or a key nothing is started", async () => {
  for (const answer of [null, undefined, {}, { authorizeUrl: "https://vendor.test" }, { browserKey: "k" }]) {
    expect(await keepConnectKey("ghl", answer)).toEqual({});
  }
  expect(jar.set).not.toHaveBeenCalled();
});

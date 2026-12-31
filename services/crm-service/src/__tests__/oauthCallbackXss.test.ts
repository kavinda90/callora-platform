/**
 * CAL-080 — GET /api/ghl-oauth/callback needs no login and answers on the app's
 * own domain, so nothing from the link, the vendor or the database may reach the
 * response or the log.
 *
 * Requests go through the real `createApp`, the real `verifyState` and the real
 * `exchangeCodeForTokens`. Only Prisma, secrets, the logger and `fetch` are fake.
 */
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach, afterAll } from "vitest";
import { openToken } from "@callora/shared";
import crypto from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { inspect } from "node:util";

const h = vi.hoisted(() => ({
  upsert: vi.fn(),
  audit: vi.fn(),
  getSecret: vi.fn(async (name: string) => `test-${name}`),
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

process.env.SECRETS_ENCRYPTION_KEY = "ab".repeat(32);
vi.mock("@callora/shared", async () => ({
  ...(await vi.importActual<Record<string, unknown>>("@callora/shared")),
  prisma: { ghlConnection: { upsert: h.upsert }, auditLog: { create: h.audit } },
  getSecret: h.getSecret,
  logger: h.log,
  wireObservabilityFront: () => () => undefined,
}));

// Importing the app must not open Redis connections.
vi.mock("bullmq", () => ({
  Queue: class {
    on() {}
  },
  Worker: class {
    on() {}
  },
}));
vi.mock("ioredis", () => {
  class Redis {
    on() {}
  }
  return { Redis, default: Redis };
});

import { createApp } from "../app.js";

const PATH = "/api/ghl-oauth/callback";
const APP_ORIGIN = "https://app.callora.test";
const STATE_SECRET = "dummy-nextauth-secret-for-cal-080-tests";
const TTL_MINUTES = 15;

const REFUSED = "The connection was refused or cancelled. Close this page and try again from Callora.";
const MISSING = "Missing code or state";
const BAD_STATE = "Invalid or expired state";
const FAILED = "The connection could not be completed. Close this page and try again from Callora.";
const NO_LOCATION = "GHL did not return a locationId — is the app installed at the location level?";

const fetchMock = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();
let server: http.Server;
const consoleSpies: ReturnType<typeof vi.spyOn>[] = [];

beforeAll(async () => {
  vi.stubEnv("NEXTAUTH_SECRET", STATE_SECRET);
  vi.stubEnv("TENANT_APP_ORIGIN", APP_ORIGIN);
  server = createApp().listen(0, "127.0.0.1");
  await new Promise<void>((r) => server.once("listening", () => r()));
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((r) => server.close(() => r()));
  vi.unstubAllEnvs();
});
beforeEach(() => {
  vi.clearAllMocks();
  h.upsert.mockResolvedValue({ id: "conn-1" });
  fetchMock.mockImplementation(async () => tokenResponse());
  vi.stubGlobal("fetch", fetchMock);
  for (const level of ["log", "info", "warn", "error", "debug"] as const) {
    consoleSpies.push(vi.spyOn(console, level).mockImplementation(() => undefined));
  }
});
afterEach(() => {
  consoleSpies.splice(0).forEach((s) => s.mockRestore());
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}
function tokenResponse(extra: Record<string, unknown> = {}) {
  return json({
    access_token: "ACCESS-TOKEN-SECRET",
    refresh_token: "REFRESH-TOKEN-SECRET",
    expires_in: 3600,
    scope: "contacts.readonly",
    locationId: "loc-1",
    companyId: "comp-1",
    ...extra,
  });
}

/** What the browser that started the connection holds (CAL-084). */
const COOKIE = "callora_connect_ghl";
const BROWSER_KEY = "browser-key-of-this-test";
const KEY_HASH = crypto.createHash("sha256").update(BROWSER_KEY).digest("base64url");
const OTHER_BROWSER = "This connection was started in another browser. Close this page and start again from Callora.";
function sign(payload: Record<string, unknown>, secret = STATE_SECRET) {
  const body = Buffer.from(JSON.stringify({ kind: "ghl", key: KEY_HASH, ...payload })).toString("base64url");
  return `${body}.${crypto.createHmac("sha256", secret).update(body).digest("base64url")}`;
}
const validState = (organizationId = "org-a") => sign({ organizationId, ts: Date.now() });

/** `http.request`, not fetch: fetch is the fake vendor. */
function get(query: string, more: Record<string, string | undefined> = {}) {
  const headers = Object.fromEntries(
    Object.entries({ cookie: `${COOKIE}=${BROWSER_KEY}`, ...more }).filter(([, v]) => v !== undefined),
  );
  const { port } = server.address() as AddressInfo;
  return new Promise<{ status: number; type: string; location?: string; headers: string; body: string }>(
    (resolve, reject) => {
      const req = http.request({ host: "127.0.0.1", port, path: `${PATH}${query}`, headers }, (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (c) => (body += c));
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            type: String(res.headers["content-type"] ?? ""),
            location: res.headers.location,
            headers: res.rawHeaders.join("\n"),
            body,
          })
        );
      });
      // A handler that throws on a non-string parameter never answers.
      req.setTimeout(2000, () => req.destroy(new Error("the callback never answered")));
      req.on("error", reject);
      req.end();
    }
  );
}

/** Everything written to the logger or the console, Error objects included. */
function logged(): string {
  const calls = [...Object.values(h.log), ...consoleSpies].flatMap((f) => (f as ReturnType<typeof vi.fn>).mock.calls);
  return inspect(calls, { depth: Infinity, maxStringLength: Infinity, maxArrayLength: Infinity });
}

function expectPlain(res: { status: number; type: string; body: string }, status: number, body: string) {
  expect(res.status).toBe(status);
  expect(res.type).toMatch(/^text\/plain\b/);
  expect(res.body).toBe(body);
}
function expectNothingDone() {
  expect(fetchMock).not.toHaveBeenCalled();
  expect(h.getSecret).not.toHaveBeenCalled();
  expect(h.upsert).not.toHaveBeenCalled();
}

// ---------------------------------------------------------------------
// Criteria 1, 2 and 4
// ---------------------------------------------------------------------

const MARK = "xssmark7f3a";
const SCRIPT = `<script>alert("${MARK}")</script>`;
const enc = encodeURIComponent;
const s = enc(SCRIPT);

type Name = "error" | "code" | "state";

/** The other parameters are valid where possible, so only the bad one can stop the request. */
function hostile(name: Name, shape: "script tag" | "repeated" | "nested"): string {
  const good: Record<string, string> = { code: "good-code", state: enc(validState()) };
  const parts: string[] = [];
  if (shape === "script tag") {
    parts.push(`${name}=${s}`);
    // A lone string `code` is legitimate input, so it goes with a forged state.
    if (name === "code") good.state = enc(sign({ organizationId: "org-a", ts: Date.now() }, "attacker"));
  } else if (shape === "repeated") {
    const first = name === "error" ? s : good[name];
    parts.push(`${name}=${first}`, `${name}=${s}`);
  } else {
    parts.push(`${name}[x]=${s}`);
  }
  for (const [k, v] of Object.entries(good)) if (k !== name) parts.push(`${k}=${v}`);
  return `?${parts.join("&")}`;
}

const EXPECTED: Record<Name, Record<"script tag" | "repeated" | "nested", string>> = {
  error: { "script tag": REFUSED, repeated: REFUSED, nested: REFUSED },
  code: { "script tag": BAD_STATE, repeated: MISSING, nested: MISSING },
  state: { "script tag": BAD_STATE, repeated: MISSING, nested: MISSING },
};

describe("a crafted link gets a fixed plain-text refusal", () => {
  const cases = (["error", "code", "state"] as const).flatMap((name) =>
    (["script tag", "repeated", "nested"] as const).map((shape) => [name, shape] as const)
  );

  it.each(cases)("%s as a %s", async (name, shape) => {
    const res = await get(hostile(name, shape));

    expectPlain(res, 400, EXPECTED[name][shape]);
    for (const piece of [MARK, "<", "alert(", s]) {
      expect(res.body).not.toContain(piece);
      expect(res.headers).not.toContain(piece);
    }
    expect(logged()).not.toContain(MARK);
    expectNothingDone();
  });

  it.each(["code", "state"] as const)("two copies of a good %s are still refused", async (name) => {
    const good = { code: "good-code", state: enc(validState()) };
    const res = await get(`?code=${good.code}&state=${good.state}&${name}=${good[name]}`);

    expectPlain(res, 400, MISSING);
    expectNothingDone();
  });

  it.each(["code", "state"] as const)("an empty %s is refused", async (name) => {
    const good = { code: "good-code", state: enc(validState()), [name]: "" };
    const res = await get(`?code=${good.code}&state=${good.state}`);

    expectPlain(res, 400, MISSING);
    expectNothingDone();
  });
});

// ---------------------------------------------------------------------
// Criterion 5 — unchanged behaviour
// ---------------------------------------------------------------------

describe("state", () => {
  const minutesAgo = (m: number) => Date.now() - m * 60_000;
  const forgedBody = () => {
    const [, sig] = validState("org-a").split(".");
    const body = Buffer.from(JSON.stringify({ organizationId: "org-b", ts: Date.now() })).toString("base64url");
    return `${body}.${sig}`;
  };

  it("missing is 400", async () => {
    expectPlain(await get("?code=good-code"), 400, MISSING);
    expectNothingDone();
  });

  it.each<[string, () => string]>([
    ["signed with another secret", () => sign({ organizationId: "org-a", ts: Date.now() }, "attacker")],
    ["re-pointed at another org under an old signature", forgedBody],
    ["unsigned", () => validState().split(".")[0]],
    ["expired", () => sign({ organizationId: "org-a", ts: minutesAgo(TTL_MINUTES + 1) })],
  ])("%s is 400", async (_name, state) => {
    expectPlain(await get(`?code=good-code&state=${enc(state())}`), 400, BAD_STATE);
    expectNothingDone();
  });

  it.each<[string, string | undefined]>([
    ["no cookie, as in a link that someone was sent", undefined],
    ["the cookie of another connection", `${COOKIE}=another-key`],
    ["the right key under another name", `other=${BROWSER_KEY}`],
  ])("%s is 400, and nothing is connected", async (_name, cookie) => {
    const res = await get(`?code=good-code&state=${enc(validState())}`, { cookie });
    expectPlain(res, 400, OTHER_BROWSER);
    expect(res.headers).not.toMatch(/set-cookie/i);
    expectNothingDone();
  });

  it("one for the other kind of connection is 400", async () => {
    const state = sign({ organizationId: "org-a", ts: Date.now(), kind: "calendar" });
    expectPlain(await get(`?code=good-code&state=${enc(state)}`), 400, BAD_STATE);
    expectNothingDone();
  });

  it("the browser's key is found among other cookies, and removed", async () => {
    const res = await get(`?code=good-code&state=${enc(validState())}`, { cookie: `a=b; ${COOKIE}=${BROWSER_KEY}; c=d` });
    expect(res.status).toBe(302);
    expect(res.headers).toMatch(new RegExp(`${COOKIE}=; Path=/api/ghl-oauth; Expires=Thu, 01 Jan 1970`));
  });

  it("just inside its lifetime is still accepted", async () => {
    const state = sign({ organizationId: "org-a", ts: minutesAgo(TTL_MINUTES - 1) });
    const res = await get(`?code=good-code&state=${enc(state)}`);

    expect(res.status).toBe(302);
    expect(h.upsert).toHaveBeenCalledTimes(1);
  });
});

describe("a valid callback", () => {
  it("leaves a row in the audit log, in the name of who started it (CAL-308)", async () => {
    const connect = (extra: object) => get(`?code=good-code&state=${enc(sign({ organizationId: "org-a", ts: Date.now(), userId: "u", ...extra }))}`);
    expect((await connect({})).status).toBe(302);
    h.audit.mockRejectedValueOnce(new Error("down"));
    expect((await connect({ impersonatedBy: "op" })).status).toBe(302);
    const [mine, operators] = h.audit.mock.calls.map(([{ data }]) => data);
    expect(mine).toMatchObject({ action: "GHL_CONNECTION_CREATE", entity: "GhlConnection", organizationId: "org-a", actorId: "u" });
    expect(mine.target).toBeUndefined();
    expect(operators).toMatchObject({ metadata: { byOperator: true }, target: "operator:op" });
    expect(JSON.stringify(h.audit.mock.calls)).not.toMatch(/TOKEN|owner@/);
  });

  it("saves the connection for the org in the state, and redirects as before", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-25T12:00:00Z") });

    // org-b in the query and a header must be ignored.
    const res = await get(`?code=good-code&state=${enc(validState("org-a"))}&organizationId=org-b`, {
      "x-organization-id": "org-b",
    });

    expect(res.status).toBe(302);
    expect(res.location).toBe(`${APP_ORIGIN}/integrations/ghl?connected=1`);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://services.leadconnectorhq.com/oauth/token");
    expect((init?.body as URLSearchParams).get("code")).toBe("good-code");

    const saved = {
      ghlLocationId: "loc-1",
      ghlCompanyId: "comp-1",
      accessToken: "ACCESS-TOKEN-SECRET",
      refreshToken: "REFRESH-TOKEN-SECRET",
      tokenExpiresAt: new Date("2026-12-25T12:59:00Z"),
      scope: "contacts.readonly",
      status: "ACTIVE",
    };
    // Stored encrypted (CAL-083): compared after opening.
    expect(JSON.stringify(h.upsert.mock.calls)).not.toContain("TOKEN-SECRET");
    const opened = (row: { accessToken: string; refreshToken: string }) => ({
      ...row,
      accessToken: openToken(row.accessToken),
      refreshToken: openToken(row.refreshToken),
    });
    const calls = h.upsert.mock.calls.map(([args]) => [{ ...args, create: opened(args.create), update: opened(args.update) }]);
    expect(calls).toEqual([
      [
        {
          where: { organizationId: "org-a" },
          create: { organizationId: "org-a", ...saved },
          update: { ...saved, errorMessage: null },
        },
      ],
    ]);
  });

  it("with no locationId in the token answer is a plain-text 400 and saves nothing", async () => {
    fetchMock.mockImplementation(async () => tokenResponse({ locationId: undefined }));

    const res = await get(`?code=good-code&state=${enc(validState())}`);

    expectPlain(res, 400, NO_LOCATION);
    expect(h.upsert).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------
// Criteria 1, 2 and 3 — failures
// ---------------------------------------------------------------------

const VENDOR = "VENDORMARKER91c2";
const CODE = "AUTHCODE-SECRET-5d1e";
const SECRETS = [VENDOR, CODE, "ACCESS-TOKEN-SECRET", "REFRESH-TOKEN-SECRET", "test-GHL_CLIENT_SECRET", "prisma"];

async function expectSafeFailure(reason: string, code = CODE) {
  const state = validState();
  const res = await get(`?code=${enc(code)}&state=${enc(state)}`);

  expectPlain(res, 500, FAILED);
  for (const secret of [...SECRETS, code, state]) {
    expect(res.body).not.toContain(secret);
    expect(res.headers).not.toContain(secret);
    expect(logged()).not.toContain(secret);
  }
  expect(h.log.error.mock.calls).toEqual([[{ reason, err: expect.objectContaining({ name: expect.any(String) }) }, "[ghl] oauth callback failed"]]);
}

describe("when the exchange or the save fails", () => {
  it("vendor refusal: short reason only", async () => {
    fetchMock.mockImplementation(async () => new Response(`${VENDOR} bad code ${CODE}`, { status: 400 }));

    await expectSafeFailure("ghl_token_exchange_400");
    expect(h.upsert).not.toHaveBeenCalled();
  });

  it("vendor refusal of a script-tag code: the code is not echoed", async () => {
    fetchMock.mockImplementation(async () => new Response(`${VENDOR} ${SCRIPT}`, { status: 400 }));

    await expectSafeFailure("ghl_token_exchange_400", SCRIPT);
    expect(logged()).not.toContain(MARK);
  });

  it("vendor answer that is not JSON: the parser quotes it, the log must not", async () => {
    fetchMock.mockImplementation(async () => new Response(`${VENDOR} <html>`, { status: 200 }));

    await expectSafeFailure("Unexpected");
    expect(h.upsert).not.toHaveBeenCalled();
  });

  it("database error: no Prisma text, code or token", async () => {
    // Prisma messages start with a newline and can quote the data being written.
    h.upsert.mockRejectedValue(
      new Error(
        `\nInvalid \`prisma.ghlConnection.upsert()\` invocation:\n${VENDOR} accessToken: "ACCESS-TOKEN-SECRET", ` +
          `refreshToken: "REFRESH-TOKEN-SECRET", code: "${CODE}"`
      )
    );

    await expectSafeFailure("unknown");
    expect(h.upsert).toHaveBeenCalledTimes(1);
  });
});

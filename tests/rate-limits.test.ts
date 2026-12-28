/**
 * CAL-072 — rate limits in the real edge bundle and the real gateway
 * (criteria 7 to 10). Date and setInterval are faked, so no window can reset
 * while a test runs. Redis, BullMQ, Prisma and the upstreams are fakes.
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import express, { type Express } from "express";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import ts from "typescript";
import http from "node:http";
import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { generateKeyPairSync } from "node:crypto";
import { request, serve, type Answer } from "./_helpers/crash-guard";
import { loadApp } from "./_helpers/load-app";
import { answers, calls } from "./_helpers/recording-prisma";

vi.hoisted(() => {
  Object.assign(process.env, {
    NODE_ENV: "test",
    NEXTAUTH_SECRET: "test-nextauth-secret-0123456789abcdef",
    PLATFORM_JWT_SECRET: "test-platform-secret-0123456789abcdef",
    REDIS_URL: "redis://127.0.0.1:1",
  });
  delete process.env.SENTRY_DSN;
});

vi.mock("../shared/src/observability/logger", () => {
  const logger = { info() {}, warn() {}, error() {}, debug() {}, child: () => logger };
  return { logger, withRequestId: () => logger };
});
vi.mock("bullmq", () => import("./_helpers/fake-bullmq"));
vi.mock("ioredis", () => import("./_helpers/fake-ioredis"));
vi.mock("@callora/shared", async () => {
  const actual = await vi.importActual<Record<string, unknown>>("@callora/shared");
  const { prisma } = await import("./_helpers/recording-prisma");
  // Not in the stand-in for the shared package, and needed to sign up and in.
  const { isStrongPassword, passwordChecks, signTenantAccessToken } = await vi.importActual<typeof import("../shared/src/auth/index")>("../shared/src/auth/index");
  return { ...actual, isStrongPassword, passwordChecks, signTenantAccessToken, prisma, default: prisma };
});

vi.setConfig({ testTimeout: 30_000 });

const SECRET = "test-nextauth-secret-0123456789abcdef";
const EDGE = "bundles/edge/src/index.ts";
const GATEWAY = "services/api-gateway/src/index.ts";

let hits = 0;
let upstream: http.Server;
const consoleLines: string[] = [];

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
  for (const method of ["log", "warn", "error"] as const) {
    vi.spyOn(console, method).mockImplementation((...args) => void consoleLines.push(args.map(String).join(" ")));
  }
  upstream = http.createServer((req, res) => {
    hits++;
    req.resume();
    res.end("upstream");
  });
  await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", () => r()));
  // Read by the entry points when they are imported, which is after this.
  const url = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
  process.env.CORE_BUNDLE_URL = process.env.IO_BUNDLE_URL = url;
  for (const name of ["AUTH", "CAMPAIGN", "LEAD", "CALLING", "CRM", "BILLING", "PLATFORM", "NOTIFICATION", "ANALYTICS"]) {
    process.env[`${name}_SERVICE_URL`] = url;
  }
  answers["user.findUnique"] = () => ({
    tokenVersion: 0,
    organizationId: "org-a",
    role: "OWNER",
    emailVerified: true,
    organization: { status: "ACTIVE" },
  });
});
afterAll(async () => {
  agent.destroy();
  upstream.closeAllConnections();
  await new Promise((r) => upstream.close(r));
  vi.useRealTimers();
  vi.restoreAllMocks();
});

// ---- Callers -------------------------------------------------------------

const agent = new http.Agent({ keepAlive: true, maxSockets: 10 });

let seq = 0;
/** A public address nobody has used yet. */
const newIp = () => `203.${(++seq >> 8) % 200}.${seq % 256}.7`;
const newUser = () => `user-${++seq}`;
const claims = (userId: string) => ({ userId, organizationId: "org-a", role: "OWNER", tokenVersion: 0 });
const sign = (payload: object, secret = SECRET, options: jwt.SignOptions = {}) => jwt.sign(payload, secret, options);
const bearer = (userId: string) => `Bearer ${sign(claims(userId))}`;

const remaining = (res: Answer) => Number(/remaining=(\d+)/.exec(String(res.headers["ratelimit"]))?.[1] ?? NaN);
const policy = (res: Answer) => res.headers["ratelimit-policy"];

type Send = (ip: string, path: string, opts?: { auth?: string; method?: string; xff?: string }) => Promise<Answer>;

/** Serve a freshly built copy of an entry point, so its limiter counters start at zero. */
const useApp = (entry: string): Send => useServer(entry).send;

function useServer(entry: string): { send: Send; port: () => number } {
  let server: Awaited<ReturnType<typeof serve>>;
  beforeAll(async () => {
    vi.resetModules();
    server = await serve((await loadApp(entry)) as never);
  }, 30_000);
  afterAll(async () => {
    await server?.close();
  });
  const send: Send = (ip, path, { auth, method = "GET", xff } = {}) =>
    request(server.port, path, {
      method,
      agent,
      headers: { "x-forwarded-for": xff ?? ip, ...(auth ? { authorization: auth } : {}) },
    });
  return { send, port: () => server.port };
}

async function many(count: number, send: (i: number) => Promise<Answer>): Promise<Answer[]> {
  const out: Answer[] = [];
  for (let i = 0; i < count; i += 10) {
    const batch = Array.from({ length: Math.min(10, count - i) }, (_, j) => send(i + j));
    out.push(...(await Promise.all(batch)));
  }
  return out;
}

const statuses = (list: Answer[], status: number) => list.filter((r) => r.status === status).length;

// ---- apiLimiter, in both (criteria 8 and 10) -----------------------------

describe.each([EDGE, GATEWAY])("apiLimiter: %s", (entry) => {
  const send = useApp(entry);

  it("gives two users at one address an allowance each, and keeps a blocked user blocked elsewhere", async () => {
    const ip = newIp();
    const [a, b] = [bearer(newUser()), bearer(newUser())];
    const first = await many(120, () => send(ip, "/api/contacts", { auth: a }));
    expect(statuses(first, 200)).toBe(120);
    expect((await send(ip, "/api/contacts", { auth: a })).status).toBe(429);

    const other = await send(ip, "/api/contacts", { auth: b });
    expect(other.status).toBe(200);
    expect(remaining(other)).toBe(119);
    expect((await send(newIp(), "/api/contacts", { auth: a })).status).toBe(429);
    // Nor did the signed-in users use the address's own allowance.
    expect(remaining(await send(ip, "/api/contacts"))).toBe(119);
  });

  it("counts one user once across addresses, tokens and API paths", async () => {
    const user = newUser();
    const tokens = [bearer(user), `Bearer ${sign({ sub: user })}`, `Bearer ${sign({ id: user })}`];
    const seen: number[] = [];
    for (const [i, path] of ["/api/contacts", "/api/leads", "/api/billing"].entries()) {
      seen.push(remaining(await send(newIp(), path, { auth: tokens[i] })));
    }
    expect(seen).toEqual([119, 118, 117]);
  });

  it("a login from before a password reset doesn't use up the new one's allowance (CAL-094)", async () => {
    const user = newUser();
    const old = await many(121, () => send(newIp(), "/api/contacts", { auth: bearer(user) }));
    expect(statuses(old, 429)).toBe(1);
    const now = `Bearer ${sign({ ...claims(user), tokenVersion: 1 })}`;
    expect(remaining(await send(newIp(), "/api/contacts", { auth: now }))).toBe(119);
  });

  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const victim = "victim-user";
  const BAD: [string, () => string | undefined][] = [
    ["no token", () => undefined],
    ["not a token", () => "Bearer not.a.token"],
    ["an empty token", () => "Bearer "],
    ["another scheme", () => `Basic ${sign(claims(victim))}`],
    ["a forged signature", () => `Bearer ${sign(claims(victim), "wrong-secret-0123456789abcdef012345")}`],
    ["the platform secret", () => `Bearer ${sign(claims(victim), process.env.PLATFORM_JWT_SECRET)}`],
    ["an expired token", () => `Bearer ${sign(claims(victim), SECRET, { expiresIn: -60 })}`],
    ["an unsigned token (alg none)", () => `Bearer ${jwt.sign(claims(victim), "", { algorithm: "none" })}`],
    ["an RS256 token", () => `Bearer ${jwt.sign(claims(victim), privateKey, { algorithm: "RS256" })}`],
    ["a signed token with no user", () => `Bearer ${sign({ organizationId: "org-a" })}`],
  ];

  it.each(BAD)("counts %s by address", async (_label, auth) => {
    const ip = newIp();
    expect(remaining(await send(ip, "/api/contacts"))).toBe(119);
    expect(remaining(await send(ip, "/api/contacts", { auth: auth() }))).toBe(118);
  });

  it("does not let forged or expired tokens use up a real user's allowance", async () => {
    const attacker = newIp();
    const real = newUser();
    const forged = `Bearer ${sign(claims(real), "wrong-secret-0123456789abcdef012345")}`;
    const expired = `Bearer ${sign(claims(real), SECRET, { expiresIn: -60 })}`;
    const answersSeen = await many(124, (i) => send(attacker, "/api/contacts", { auth: i % 2 ? forged : expired }));
    expect(statuses(answersSeen, 429)).toBe(4);
    const own = await send(newIp(), "/api/contacts", { auth: bearer(real) });
    expect(own.status).toBe(200);
    expect(remaining(own)).toBe(119);
  });

  it("gives no new allowance for each different forged token", async () => {
    const ip = newIp();
    const list = await many(125, (i) =>
      send(ip, "/api/contacts", { auth: `Bearer ${sign(claims(`made-up-${i}`), "wrong-secret-0123456789abcdef012345")}` })
    );
    expect(statuses(list, 401)).toBe(120);
    expect(statuses(list, 429)).toBe(5);
  });

  it("refuses over the limit with the usual body and headers, and reads and calls nothing", async () => {
    const auth = bearer(newUser());
    const ip = newIp();
    await many(120, () => send(ip, "/api/contacts", { auth }));
    hits = calls.length = 0;
    for (const path of ["/api/contacts", "/api/me/status", "/api/developer/keys", "/api/audit-log", "/api/leads"]) {
      const res = await send(ip, path, { auth });
      expect(res.status, path).toBe(429);
      expect(res.body).toBe('{"error":"Rate limit exceeded."}');
      expect(policy(res)).toBe("120;w=60");
      expect(res.headers["ratelimit"]).toBe("limit=120, remaining=0, reset=60");
      expect(res.headers["retry-after"]).toBe("60");
      expect(Object.keys(res.headers).filter((h) => h.startsWith("x-ratelimit"))).toEqual([]);
    }
    expect(hits).toBe(0);
    expect(calls).toEqual([]);
  });

  it("limits an API-key caller by address, without calling the upstream once over", async () => {
    const ip = newIp();
    const list = await many(121, (i) => send(ip, "/api/v1/leads", { auth: `Bearer cal_key_${i}` }));
    expect(statuses(list, 200)).toBe(120);
    expect(statuses(list, 429)).toBe(1);
    hits = 0;
    expect((await send(ip, "/api/v1/leads", { auth: "Bearer cal_other" })).status).toBe(429);
    expect(hits).toBe(0);
  });

  it("raises no rate-limiter configuration warning", () => {
    expect(consoleLines.filter((l) => /ERR_ERL|ValidationError/.test(l))).toEqual([]);
  });
});

describe("gateway: limits that did not change", () => {
  const send = useApp(GATEWAY);

  it.each([
    ["/api/contacts", "120;w=60"],
    ["/api/me/status", "120;w=60"],
    ["/api/auth/login", "20;w=900"],
    ["/api/platform/plans", "60;w=60"],
  ])("%s has %s", async (path, expected) => {
    expect(policy(await send(newIp(), path))).toBe(expected);
  });
});

// ---- edge: which limiter counts what (criteria 7 and 10) -----------------

describe("edge: one limiter for each request", () => {
  const { send, port } = useServer(EDGE);
  const login = (ip: string) => send(ip, "/api/auth/probe");
  const platform = (ip: string) => send(ip, "/api/platform/plans");

  it.each([
    ["/api/contacts", "120;w=60"],
    ["/api/me/status", "120;w=60"],
    ["/api/auth/login", "200;w=900"],
    ["/api/platform/plans", "60;w=60"],
    ["/API/AUTH/probe", "200;w=900"],
    ["/API/Platform/plans", "60;w=60"],
  ])("%s has %s", async (path, expected) => {
    expect(policy(await send(newIp(), path))).toBe(expected);
  });

  it("counts what has no limit of its own: 1200 a minute from one address (CAL-094)", async () => {
    const ip = newIp();
    const broken = (path = "/api/contacts-x") =>
      request(port(), path, { method: "POST", agent, body: "{", headers: { "x-forwarded-for": ip, "content-type": "application/json" } });
    const list = await many(1200, (i) => (i % 2 ? broken() : send(ip, "/api/nothing")));
    expect(statuses(list, 429)).toBe(0);
    for (const res of [await broken(), await broken("//api/contacts"), await broken("/%61pi/contacts"), await send(ip, "/api/nothing"), await send(ip, "/API/contacts")]) {
      expect(res.status).toBe(429);
      expect(res.body).toBe('{"error":"Rate limit exceeded."}');
    }
    expect((await send(newIp(), "/api/nothing")).status).toBe(404);
    // Stripe and Vapi send from few addresses, and a refused event may be lost.
    for (const path of ["/api/billing/webhook", "/api/vapi/webhook"]) {
      expect((await send(ip, path, { method: "POST" })).status, path).not.toBe(429);
    }
    // The frontend's own requests come from a private address.
    expect(statuses(await many(1210, () => send("10.0.0.7", "/api/nothing")), 429)).toBe(0);
  });

  it("does not take tenant requests out of the login or platform allowance", async () => {
    const ip = newIp();
    const paths = ["/api/contacts", "/api/campaigns", "/api/me/status", "/api/developer/keys", "/api/audit-log", "/api/v1/leads", "/api/email/x", "/api/nothing"];
    await many(80, (i) => send(ip, paths[i % paths.length]));
    expect(remaining(await login(ip))).toBe(199);
    expect(remaining(await platform(ip))).toBe(59);
  });

  it.each(["/api/platform/auth/login", "/API/Platform/AUTH/login"])(
    "counts platform sign-in (%s) against the login and the platform limiter",
    async (path) => {
      const ip = newIp();
      expect((await send(ip, path, { method: "POST" })).status).not.toBe(429);
      expect(remaining(await login(ip))).toBe(198);
      expect(remaining(await platform(ip))).toBe(58);
    }
  );

  it("does not count other platform requests against the login limiter", async () => {
    const ip = newIp();
    await platform(ip);
    expect(remaining(await login(ip))).toBe(199);
  });

  it.each([
    "/api/me/status",
    "/api/me/not-a-route",
    "/api/developer/keys",
    "/api/developer/not-a-route",
    "/api/audit-log",
    "/api/audit-log/not-a-route",
    "/API/Me/status",
    "/api/AUDIT-LOG",
  ])("counts %s once, signed in or not", async (path) => {
    const auth = bearer(newUser());
    const ip = newIp();
    expect(remaining(await send(ip, path, { auth }))).toBe(119);
    expect(remaining(await send(ip, path, { auth }))).toBe(118);
    expect(remaining(await send(ip, path))).toBe(119);
    expect(remaining(await send(ip, path))).toBe(118);
  });

  it("limits /api/me, /api/developer and /api/audit-log at 120 for a user, with no database read after", async () => {
    const auth = bearer(newUser());
    const paths = ["/api/me/status", "/api/developer/keys", "/api/audit-log"];
    const list = await many(120, (i) => send(newIp(), paths[i % 3], { auth }));
    expect(statuses(list, 429)).toBe(0);
    calls.length = 0;
    for (const path of paths) expect((await send(newIp(), path, { auth })).status).toBe(429);
    expect(calls).toEqual([]);
  });

  it("blocks platform sign-in after 60 a minute and, from the same address, the login limit after 200", async () => {
    const ip = newIp();
    const signIn = () => send(ip, "/api/platform/auth/login", { method: "POST" });
    const list = await many(200, signIn);
    expect(statuses(list, 429)).toBe(140);
    const refused = await signIn();
    expect(refused.status).toBe(429);
    expect(refused.body).toBe('{"error":"Too many auth attempts. Try again in 15 minutes."}');
    expect(policy(refused)).toBe("200;w=900");
    calls.length = 0;
    await signIn();
    expect(calls).toEqual([]);
  });

  it("answers over the platform limit as before, with no database read", async () => {
    const ip = newIp();
    const auth = `Bearer ${sign({ id: "admin-1" }, process.env.PLATFORM_JWT_SECRET)}`;
    await many(60, () => send(ip, "/api/platform/plans", { auth }));
    calls.length = 0;
    const res = await send(ip, "/api/platform/plans", { auth });
    expect(res.status).toBe(429);
    expect(res.body).toBe("Too many requests, please try again later.");
    expect(res.headers["retry-after"]).toBe("60");
    expect(calls).toEqual([]);
  });
});

// ---- edge: requests that send an email (CAL-145) -------------------------

describe("edge: requests that make us email someone", () => {
  const { send, port } = useServer(EDGE);
  const post = (ip: string, path: string) => send(ip, path, { method: "POST" });

  it("allows ten an hour from one address, for password reset and verification together", async () => {
    const ip = newIp();
    const paths = ["/api/auth/forgot-password", "/api/auth//resend-verification", "/API/auth/Forgot-Password/"];
    for (let i = 0; i < 10; i++) expect((await post(ip, paths[i % 3])).status).toBe(200);
    for (const path of paths) {
      const res = await post(ip, path);
      expect(res.status, path).toBe(429);
      expect(policy(res)).toBe("10;w=3600");
      expect(JSON.parse(res.body).message).toMatch(/Try again in an hour/);
    }
    expect((await post(newIp(), paths[0])).status).toBe(200);
    // Signing in still works from there.
    expect((await post(ip, "/api/auth/login")).status).not.toBe(429);
  });

  describe("sign-up", () => {
    const REGISTER = "/api/auth/register";
    const NEW = JSON.stringify({ email: "new@customer.test", password: "Correct-Horse-9", name: "New", orgName: "Customer" });
    const signUp = (ip: string, path = REGISTER, opts: { body?: string; timeoutMs?: number } = {}) =>
      request(port(), path, { method: "POST", body: NEW, headers: { "x-forwarded-for": ip, "content-type": "application/json" }, ...opts });
    let created = 0;
    let slow = 0;
    let before: typeof answers;
    beforeAll(() => void (before = { ...answers }));
    beforeEach(() => {
      created = slow = 0;
      answers["user.findUnique"] = () => null;
      answers["plan.findUnique"] = answers["plan.findFirst"] = () => ({ id: "free", tier: "FREE", seatLimit: 1 });
      answers["$transaction"] = async () => {
        await new Promise((r) => setTimeout(r, slow));
        created++;
        return { id: `new-${created}`, email: "new@customer.test" };
      };
    });
    afterAll(() => {
      for (const key of Object.keys(answers)) delete answers[key];
      Object.assign(answers, before);
    });
    // Each sign-up here has its own address, or auth-service's limit per mailbox would refuse it.
    let n = 0;
    const fresh = () => NEW.replace("new@", `new${++n}@`);

    it.each([REGISTER, "/api/auth//register", "/API/Auth/Register/"])("ten an hour from one address (%s)", async (path) => {
      const ip = newIp();
      for (let i = 0; i < 10; i++) expect((await signUp(ip, path, { body: fresh() })).status).toBe(201);
      const refused = await signUp(ip, path, { body: fresh() });
      expect(refused.status).toBe(429);
      expect(JSON.parse(refused.body).message).toMatch(/Try again in an hour/);
      expect((await signUp(ip, REGISTER, { body: fresh() })).status).toBe(429);
      expect(created).toBe(10);
      expect((await signUp(newIp(), path, { body: fresh() })).status).toBe(201);
    });

    it("twenty at once: ten", async () => {
      const ip = newIp();
      const all = await Promise.all(Array.from({ length: 20 }, () => signUp(ip, REGISTER, { body: fresh() })));
      expect(statuses(all, 201)).toBe(10);
      expect(created).toBe(10);
    });

    it("hanging up before the answer doesn't make it free", async () => {
      const ip = newIp();
      slow = 150;
      for (let i = 0; i < 10; i++) {
        await expect(signUp(ip, REGISTER, { body: fresh(), timeoutMs: 120 })).rejects.toThrow();
      }
      await vi.waitFor(() => expect(created).toBe(10));
      expect((await signUp(ip, REGISTER, { body: fresh() })).status).toBe(429);
    });

    it("a refused sign-up doesn't count", async () => {
      const ip = newIp();
      for (let i = 0; i < 14; i++) expect((await signUp(ip, REGISTER, { body: "{}" })).status).toBe(400);
      const res = await signUp(ip, REGISTER, { body: fresh() });
      expect(res.status).toBe(201);
      expect(policy(res)).toBe("10;w=3600");
      expect(remaining(res)).toBe(9);
    });

    it("refusals by the limiter give their place back too", async () => {
      const ip = newIp();
      const weak = NEW.replace("Correct-Horse-9", "weak");
      let open!: () => void;
      const gate = new Promise<void>((r) => (open = r));
      const plain = answers["$transaction"];
      answers["$transaction"] = async () => {
        await gate;
        throw new Error("refused");
      };
      // Ten password hashes at once take a while on a busy machine.
      const pending = Array.from({ length: 10 }, () => signUp(ip, REGISTER, { body: fresh(), timeoutMs: 20_000 }));
      await vi.waitFor(async () => expect((await signUp(ip, REGISTER, { body: weak })).status).toBe(429), { timeout: 10_000 });
      for (let i = 0; i < 5; i++) expect((await signUp(ip, REGISTER, { body: weak })).status).toBe(429);
      open();
      expect(statuses(await Promise.all(pending), 500)).toBe(10);
      answers["$transaction"] = plain;
      const res = await signUp(ip, REGISTER, { body: fresh() });
      expect(res.status).toBe(201);
      expect(remaining(res)).toBe(9);
    }, 30_000);

    it("a private address, the frontend itself, is not limited", async () => {
      for (let i = 0; i < 12; i++) expect((await signUp("172.18.0.5", REGISTER, { body: fresh() })).status).toBe(201);
      for (let i = 0; i < 12; i++) expect((await post("172.18.0.5", "/api/auth/forgot-password")).status).toBe(200);
    });
  });
});

it.each(["/register", "/forgot-password", "/resend-verification"])("the gateway limits %s through a router too", (path) => {
  const source = readFileSync(new URL("../services/api-gateway/src/index.ts", import.meta.url), "utf8");
  expect(source).toContain(`accountLimits.post("${path}", `);
  expect(source.indexOf('app.use("/api/auth", accountLimits)')).toBeLessThan(source.indexOf('app.use("/api/auth", authLimiter'));
});

it("clientIpHeader passes the visitor's address on, and nothing when there is none", async () => {
  const source = readFileSync(new URL("../frontend/src/lib/clientIp.ts", import.meta.url), "utf8");
  const js = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const run = (incoming: Record<string, string>) => {
    const module = { exports: {} as { clientIpHeader: () => Promise<Record<string, string>> } };
    new Function("require", "exports", js)(() => ({ headers: async () => new Headers(incoming) }), module.exports);
    return module.exports.clientIpHeader();
  };
  expect(await run({ "x-forwarded-for": "203.0.113.9" })).toEqual({ "X-Forwarded-For": "203.0.113.9" });
  expect(await run({ "x-real-ip": "203.0.113.9" })).toEqual({});
});

// ---- edge: who skips the login limiter (criterion 9) ---------------------

describe("edge: wrong passwords per account, seen by the visitor's own address (CAL-154)", () => {
  const { port } = useServer(EDGE);
  const hash = bcrypt.hashSync("Correct-Horse-9", 4);

  it.each([
    ["/api/auth/login", "user.findUnique", { password: hash }],
    ["/api/platform/auth/login", "platformUser.findUnique", { passwordHash: hash }],
  ])("%s", async (path, query, secret) => {
    const before = answers[query];
    answers[query] = () => ({ id: "x", email: "x@acme.test", organizationId: "org-a", role: "ADMIN", emailVerified: true, ...secret });
    const login = async (ip: string, password: string) =>
      (
        await request(port(), path, {
          method: "POST",
          body: JSON.stringify({ email: "x@acme.test", password }),
          headers: { "x-forwarded-for": ip, "content-type": "application/json" },
        })
      ).status;
    try {
      const own = newIp();
      expect(await login(own, "Correct-Horse-9")).toBe(200);
      const strangers = await Promise.all(Array.from({ length: 25 }, () => login(newIp(), "wrong")));
      expect(strangers.filter((status) => status === 401)).toHaveLength(20);
      expect(await login(newIp(), "Correct-Horse-9")).toBe(429);
      expect(await login(own, "Correct-Horse-9")).toBe(200);
      // An address that the visitor puts in front doesn't count.
      expect(await login(`${own}, ${newIp()}`, "Correct-Horse-9")).toBe(429);
    } finally {
      if (before) answers[query] = before;
      else delete answers[query];
    }
  });
});

describe("edge: private addresses", () => {
  const send = useApp(EDGE);

  it.each([
    "10.0.0.1",
    "10.255.255.255",
    "172.16.0.0",
    "172.16.0.1",
    "172.20.5.5",
    "172.29.0.1",
    "172.30.0.1",
    "172.31.255.255",
    "192.168.0.1",
    "127.0.0.1",
    "::1",
    "::ffff:10.1.2.3",
    "::ffff:172.16.0.1",
    "::ffff:172.31.255.255",
    "::ffff:192.168.1.1",
    "::ffff:127.0.0.1",
  ])("skips the login limiter for %s", async (ip) => {
    const res = await send(ip, "/api/auth/probe");
    expect(res.status).toBe(404);
    expect(policy(res)).toBeUndefined();
  });

  it.each([
    "172.0.0.1",
    "172.1.0.1",
    "172.2.0.1",
    "172.3.0.1",
    "172.15.0.1",
    "172.15.255.255",
    "172.32.0.0",
    "172.32.0.1",
    "172.160.0.1",
    "172.217.3.4",
    "172.255.0.1",
    "192.169.0.1",
    "192.167.0.1",
    "11.0.0.1",
    "100.64.0.1",
    "8.8.8.8",
    "::ffff:172.15.255.255",
    "::ffff:172.32.0.1",
    "::ffff:8.8.8.8",
    "2001:db8::1",
    "fe80::1",
    "::2",
  ])("limits %s", async (ip) => {
    expect(policy(await send(ip, "/api/auth/probe"))).toBe("200;w=900");
  });

  it.each([
    "10.0.0.1, 8.8.4.4",
    "127.0.0.1, 8.8.4.4",
    "::1, 8.8.4.4",
    "192.168.1.1, 172.16.0.1, 8.8.4.4",
  ])("is not fooled by X-Forwarded-For '%s': only the proxy's entry counts", async (xff) => {
    expect(policy(await send("", "/api/auth/probe", { xff }))).toBe("200;w=900");
  });

  it("keeps one count for a public caller who varies the spoofed entries", async () => {
    const seen: number[] = [];
    for (const fake of ["10.0.0.1", "10.0.0.2", "172.16.9.9"]) {
      seen.push(remaining(await send("", "/api/auth/probe", { xff: `${fake}, 198.51.100.77` })));
    }
    expect(seen).toEqual([199, 198, 197]);
  });

  it("does not skip apiLimiter for a private address: the frontend's own address is limited when not signed in", async () => {
    expect(policy(await send("172.18.0.5", "/api/contacts"))).toBe("120;w=60");
  });
});

// ---- edge: every route (criterion 7) -------------------------------------

interface Layer {
  name: string;
  route?: { path: string; methods: Record<string, boolean> };
  regexp: RegExp & { fast_slash?: boolean };
  handle: ((...args: unknown[]) => unknown) & { stack?: Layer[] };
}

/** The path a router or middleware is mounted on; null when mounted on a list of paths. */
function mountOf(layer: Layer): string | null {
  if (layer.regexp.fast_slash) return "";
  const source = layer.regexp.source;
  if (source.includes("|^") || !source.startsWith("^") || !source.endsWith("\\/?(?=\\/|$)")) return null;
  return source.slice(1, -"\\/?(?=\\/|$)".length).replace(/\\(.)/g, "$1");
}

describe("edge: no route without a limiter", () => {
  let server: Awaited<ReturnType<typeof serve>>;
  const probes = new Set<string>();
  let pathLists = 0;

  beforeAll(async () => {
    vi.resetModules();
    const proto = express.application as unknown as { use: (...args: unknown[]) => unknown };
    const { use } = proto;
    const children: Express[] = [];
    proto.use = function (this: unknown, ...args: unknown[]) {
      for (const a of args.flat()) {
        if (typeof a === "function" && "handle" in a && "set" in a) children.push(a as unknown as Express);
      }
      return use.apply(this, args);
    };
    let app: Express;
    try {
      app = await loadApp(EDGE);
    } finally {
      proto.use = use;
    }

    const walk = (stack: Layer[], prefix: string) => {
      for (const layer of stack) {
        if (layer.route) {
          const path = (prefix + layer.route.path).replace(/:\w+/g, "x1").replace(/(.)\/$/, "$1");
          for (const method of Object.keys(layer.route.methods)) probes.add(`${method.toUpperCase()} ${path}`);
          continue;
        }
        const mount = mountOf(layer);
        if (mount === null) pathLists++;
        else if (layer.handle.stack) walk(layer.handle.stack, prefix + mount);
        // A handler on a path, such as a proxy or a limiter's neighbour.
        else if (mount !== "" && layer.handle.length < 4) probes.add(`GET ${prefix + mount}/probe`);
      }
    };
    for (const a of [app, ...children]) walk((a as unknown as { _router: { stack: Layer[] } })._router.stack, "");
    server = await serve(app as never);
  }, 30_000);
  afterAll(async () => {
    await server?.close();
  });

  it("finds the routes, proxies and in-process apps", () => {
    expect(probes.size).toBeGreaterThanOrEqual(90);
    for (const known of ["POST /api/auth/login", "GET /api/platform/organizations", "GET /api/me/status", "GET /api/contacts/probe", "GET /api/webhooks/probe"]) {
      expect([...probes]).toContain(known);
    }
    // The two limiters mounted on a list of paths; a route mounted that way would be missed.
    expect(pathLists).toBe(2);
  });

  it("limits every one of them except health, metrics, status, the Stripe webhook and the internal counters", async () => {
    const unlimited: string[] = [];
    for (const probe of probes) {
      const [method, path] = probe.split(" ");
      const res = await request(server.port, path, { method, headers: { "x-forwarded-for": newIp() }, timeoutMs: 10_000 });
      if (!policy(res)) unlimited.push(probe);
    }
    expect(unlimited.sort()).toEqual([
      "GET /api/status",
      "GET /health",
      // Not under /api, so Caddy does not send them to edge (CAL-068 review).
      // The token check on the whole of /internal (CAL-082).
      "GET /internal/probe",
      "GET /internal/rate-limit/x1/x1",
      "GET /metrics",
      "POST /api/billing/webhook",
      "POST /internal/rate-limit/x1/x1/increment",
    ]);
  });
});

/**
 * CAL-078 — every route of the three production programs is called without a login, with one that was
 * ended, and, where customers don't belong, with a customer's own. Each must be refused
 * before anything is read or done. A route that is open on purpose is listed with its reason.
 *
 * Not covered: which customer's rows a signed-in route returns (the isolation checks).
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import express, { type Express } from "express";
import jwt from "jsonwebtoken";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { loadApp } from "./_helpers/load-app";

const h = vi.hoisted(() => {
  Object.assign(process.env, {
    NODE_ENV: "test",
    NEXTAUTH_SECRET: "test-nextauth-secret-0123456789abcdef",
    PLATFORM_JWT_SECRET: "test-platform-secret-0123456789abcdef",
    INTERNAL_SERVICE_TOKEN: "test-internal-token-0123456789abcdef",
    DNC_HASH_PEPPER: "test-pepper",
    VAPI_WEBHOOK_SECRET: "test-vapi-secret",
    REDIS_URL: "redis://127.0.0.1:1",
  });
  return { touched: [] as string[], forwarded: [] as string[] };
});
vi.mock("bullmq", async () => import("./_helpers/fake-bullmq"));
vi.mock("ioredis", async () => import("./_helpers/fake-ioredis"));
/** Knows one signed-in customer, and notes every other use of the database. */
vi.mock("@callora/shared", async () => {
  const user = { id: "u", organizationId: "a", role: "ADMIN", tokenVersion: 2, emailVerified: true, organization: { status: "ACTIVE", gdprDeletedAt: null } };
  const note = (what: string) => async () => (h.touched.push(what), null);
  const model = (name: string) =>
    new Proxy({}, { get: (_t, op: string) => (name === "user" && op === "findUnique" ? async () => user : note(`${name}.${op}`)) });
  const prisma = new Proxy({}, { get: (_t, name: string) => (name.startsWith("$") ? note(name) : model(name)) });
  return { ...(await vi.importActual<object>("@callora/shared")), prisma };
});

/** What the login checks answer. A refusal in other words doesn't show that one was asked. */
const REFUSALS = new Set([
  "Missing or invalid Authorization header",
  "Unauthorized: Missing token",
  "Unauthorized: Invalid token",
  "Unauthorized: Token revoked",
  "internal auth required",
  "missing_admin_token",
  "invalid_admin_token",
  "passed on", // our stand-in for core and io
]);

/**
 * Open on purpose, and why. That the proof is really asked for is tested with each
 * route, not here.
 */
const INSIDE = "Caddy sends visitors only to /api, so it is reachable only from inside";
const BEFORE_LOGIN = "for people who can't sign in yet";
const EMAILED = "the link of an email holds the proof";
const SIGNED = "the vendor's signature is checked";
const CONNECT = "a vendor sends the browser back here; the state is signed and tied to that browser";
const ZAPIER = "the customer's own Zapier token is checked";
const OPEN: Record<string, string> = {
  "edge GET /metrics": INSIDE,
  "core GET /metrics": INSIDE,
  "io GET /metrics": INSIDE,
  "edge GET /health": INSIDE,
  "core GET /health": INSIDE,
  "io GET /health": INSIDE,
  "edge GET /api/status": "says only whether Callora works",
  "edge POST /api/auth/register": BEFORE_LOGIN,
  "edge POST /api/auth/forgot-password": BEFORE_LOGIN,
  "edge POST /api/auth/resend-verification": BEFORE_LOGIN,
  "edge POST /api/platform/auth/login": BEFORE_LOGIN,
  "edge POST /api/auth/login": BEFORE_LOGIN,
  "edge POST /api/auth/verify-email": EMAILED,
  "edge POST /api/auth/reset-password": EMAILED,
  "edge POST /api/auth/invitations/preview": EMAILED,
  "edge POST /api/auth/invitations/accept": EMAILED,
  "io GET /api/email/unsubscribe": EMAILED,
  "io POST /api/email/unsubscribe": EMAILED,
  "io GET /api/cold-email/track/open/:sendId/:hashWithExt": EMAILED,
  "io GET /api/cold-email/track/click/:sendId/:hash": EMAILED,
  "io POST /api/billing/webhook": SIGNED,
  "io POST /api/vapi/webhook": SIGNED,
  "core POST /api/ghl-webhook": SIGNED,
  "io POST /api/email/webhook/resend": SIGNED,
  "io POST /api/cold-email/inbound/resend": SIGNED,
  "core GET /api/ghl-oauth/callback": CONNECT,
  "io GET /api/calendar-oauth/callback": CONNECT,
  "core POST /api/webhooks/zapier/subscribe": ZAPIER,
  "core DELETE /api/webhooks/zapier/unsubscribe": ZAPIER,
};

type Layer = { name: string; regexp: RegExp & { fast_slash?: boolean }; route?: { path: string; methods: Record<string, boolean> }; handle: { stack?: Layer[] } };
/** Mounted on a list of paths: such a handler must be a limit, never a route. */
const onPathLists: string[] = [];

/** Requests to a handler on a path, such as a proxy or a limit. There may be nothing behind it. */
const guesses = new Set<string>();

/** Every "METHOD /path" of an app, and the guesses. */
function routesOf(app: Express): string[] {
  const visit = (stack: Layer[], prefix: string): string[] =>
    stack.flatMap((layer) => {
      if (layer.route) {
        const path = (prefix + layer.route.path).replace(/(.)\/$/, "$1");
        return Object.keys(layer.route.methods).map((method) => `${method.toUpperCase()} ${path}`);
      }
      const mount = layer.regexp.fast_slash ? "" : layer.regexp.source.replace(/^\^/, "").replace("\\/?(?=\\/|$)", "").replace(/\\(.)/g, "$1");
      if (!/^[\w/-]*$/.test(mount)) return onPathLists.push(layer.name), [];
      if (layer.handle.stack) return visit(layer.handle.stack, prefix + mount);
      if (!mount) return [];
      const tries = ["GET", "POST"].flatMap((method) => [`${method} ${prefix + mount}`, `${method} ${prefix + mount}/x1`]);
      return tries.map((guess) => (guesses.add(guess), guess));
    });
  return visit((app as unknown as { _router: { stack: Layer[] } })._router.stack, "");
}

let visitor = 0;
/** The version of the login. Another user each time, or the limits answer first. */
const login = (tokenVersion: number) =>
  jwt.sign({ userId: `u${visitor}`, organizationId: "a", email: "a@example.test", role: "ADMIN", tokenVersion }, process.env.NEXTAUTH_SECRET!, { expiresIn: 600 });
const ENDED = 1;
const CURRENT = 2;

/** The three programs that run in production. */
const BUNDLES = ["edge", "core", "io"];
const running: { name: string; routes: string[]; server: Server }[] = [];
const listen = (server: Server) =>
  new Promise<string>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`))
  );
/** Instead of core and io: what edge passes on is refused there, or listed as open there. */
const standIn = createServer((req, res) => {
  h.forwarded.push(req.url!);
  res.writeHead(401).end('{"error":"passed on"}');
});
beforeAll(async () => {
  process.env.CORE_BUNDLE_URL = process.env.IO_BUNDLE_URL = await listen(standIn);
  // Apps inside an app, which Express hides behind a plain function.
  const proto = express.application as unknown as { use: (...args: unknown[]) => unknown };
  const { use } = proto;
  let inside: Express[] = [];
  proto.use = function (this: unknown, ...args: unknown[]) {
    const apps = args.flat().filter((a): a is Express => typeof a === "function" && "handle" in a && "set" in a);
    if (apps.length && typeof args[0] === "string") throw new Error(`an app on a path: ${args[0]}`);
    inside.push(...apps);
    return use.apply(this, args);
  };
  try {
    for (const name of BUNDLES) {
      inside = [];
      const app = await loadApp(`bundles/${name}/src/index.ts`);
      // Not app.listen: loadApp leaves a stand-in there.
      const server = createServer(app);
      await listen(server);
      const routes = [...new Set([app, ...inside].flatMap(routesOf))];
      running.push({ name, routes, server });
    }
  } finally {
    proto.use = use;
  }
}, 60_000);
afterAll(() => [...running.map((r) => r.server), standIn].forEach((server) => (server.closeAllConnections(), server.close())));
beforeEach(() => void vi.spyOn(console, "error").mockImplementation(() => undefined));

/** What a request got, or null if it was refused before anything happened. */
async function getsIn(server: Server, route: string, version?: number): Promise<string | null> {
  const [method, path] = route.split(" ");
  h.touched.length = 0;
  visitor++;
  const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${path.replace(/:\w+/g, "x1")}`, {
    method,
    redirect: "manual",
    // Another visitor each time, or the limits answer first.
    headers: { "content-type": "application/json", "x-forwarded-for": `198.18.${visitor >> 8}.${visitor & 255}`, ...(version && { authorization: `Bearer ${login(version)}` }) },
    body: method === "GET" ? undefined : "{}",
  });
  const text = await res.text();
  const inWords = [401, 403].includes(res.status) && text.startsWith("{") && REFUSALS.has(JSON.parse(text).error);
  const nothingThere = guesses.has(route) && res.status === 404;
  const refused = (inWords || nothingThere) && h.touched.length === 0;
  return refused ? null : `${res.status} ${h.touched.join(",")}`.trim();
}

it("finds the routes of every service", () => {
  expect(running.map(({ name }) => name)).toEqual(BUNDLES);
  expect(running.flatMap(({ routes }) => routes).length).toBeGreaterThan(300);
  // edge's two limits. Anything else mounted on a list of paths isn't tried here.
  expect(onPathLists).toHaveLength(2);
});

it("no route answers without a current login, except the listed ones", async () => {
  const open: Record<string, string> = {};
  for (const { name, routes, server } of running) {
    for (const route of routes) {
      for (const version of [undefined, ENDED]) {
        const got = await getsIn(server, route, version);
        if (got) open[`${name} ${route}`] = got;
      }
    }
  }
  expect(Object.keys(open).sort(), JSON.stringify(open)).toEqual(Object.keys(OPEN).sort());
  expect(h.forwarded.length).toBeGreaterThan(30);
  // "/health": what edge's own status page asks.
  expect(h.forwarded.filter((path) => !path.startsWith("/api/") && path !== "/health")).toEqual([]);
}, 60_000);

it("a customer's login opens no operator's or internal route", async () => {
  const core = running.find(({ name }) => name === "core")!;
  expect(await getsIn(core.server, "GET /api/contacts", CURRENT), "the login works").not.toBeNull();
  const open: string[] = [];
  for (const { name, routes, server } of running) {
    for (const route of routes.filter((r) => / \/(internal|api\/platform|api\/cold-email\/admin)\//.test(r))) {
      if (!(`${name} ${route}` in OPEN) && (await getsIn(server, route, CURRENT))) open.push(`${name} ${route}`);
    }
  }
  expect(open).toEqual([]);
}, 60_000);

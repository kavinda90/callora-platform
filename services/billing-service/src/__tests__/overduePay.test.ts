/**
 * CAL-071 — an overdue customer pays in the app: GET /owed, POST /portal,
 * POST /sync, the gate in front of them, and what a suspended organisation can
 * never cause.
 *
 * Real `createApp`, real session check, real Stripe library talking to a fake
 * Stripe on loopback that records every request, and a fake database that
 * honours `where`. Sister services are recorded and never reached.
 */
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach, afterAll } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { inspect } from "node:util";
import jwt from "jsonwebtoken";
import Stripe from "stripe";
import { prisma } from "@callora/shared";
import { createApp, billingRouter } from "../app.js";
import { authenticateBilling } from "../middleware/requireAuth.js";

const SECRET = "test-nextauth-secret-0123456789abcdef";
const WEBHOOK_SECRET = "whsec_cal071";

const h = vi.hoisted(() => {
  process.env.NEXTAUTH_SECRET = "test-nextauth-secret-0123456789abcdef";
  process.env.TENANT_APP_ORIGIN = "http://app.test";
  process.env.NOTIFICATION_SERVICE_URL = "http://notification.test";
  return {
    stripePort: 0,
    stripeKey: "sk_test_dummy",
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    /** Replaces one answer of the real session check. */
    session: null as null | Record<string, unknown>,
  };
});

vi.mock("@callora/shared", async () => {
  const actual = await vi.importActual<any>("@callora/shared");
  return {
    ...actual,
    checkTenantSession: async (...args: unknown[]) => h.session ?? actual.checkTenantSession(...args),
    prisma: (await vi.importActual<any>("../../../../tests/_helpers/fake-org-db")).fakeOrgDb(),
    isOrgClosed: (await vi.importActual<any>("../../../../shared/src/quota/index")).isOrgClosed,
    getSecret: async (name: string) => {
      if (name === "STRIPE_WEBHOOK_SECRET") return "whsec_cal071";
      return name === "STRIPE_SECRET_KEY" ? h.stripeKey : "";
    },
    logger: h.log,
    timeVendorCall: (_v: string, _o: string, fn: () => unknown) => fn(),
  };
});
vi.mock("../../../../shared/src/prisma/index", async () => ({
  default: (await vi.importActual<any>("../../../../tests/_helpers/fake-org-db")).fakeOrgDb(),
}));
// The crash guard's own logger writes past `console`: capture what it logs too.
vi.mock("../../../../shared/src/observability/logger", async () => ({
  ...(await vi.importActual<object>("../../../../shared/src/observability/logger")),
  logger: h.log,
}));
// The real library, pointed at the fake Stripe below.
vi.mock("stripe", async () => {
  const actual = await vi.importActual<any>("stripe");
  const Real = actual.default ?? actual;
  return {
    default: class extends Real {
      constructor(key: string, config: object) {
        super(key, { ...config, host: "127.0.0.1", port: h.stripePort, protocol: "http", maxNetworkRetries: 0 });
      }
    },
  };
});
vi.mock("../lib/queue.js", () => ({ redisConnection: { get: async () => null, set: async () => undefined } }));

// The shape of tests/_helpers/fake-org-db.ts; importing its type would leave tsc's rootDir.
type Row = Record<string, any>;
interface FakeDb {
  writes: string[];
  reset(): void;
  seed(model: string, ...rows: Row[]): void;
  rows(model: string): Row[];
  row(model: string, id: string): Row | undefined;
  snapshot(): Record<string, Row[]>;
  failOnce(model: string, op: string): void;
  after(model: string, op: string, fn: () => void): void;
}
const db = prisma as unknown as FakeDb;

// ---------------------------------------------------------------------------
// Fake Stripe
// ---------------------------------------------------------------------------
const MARKER = "STRIPE-MESSAGE-MARKER";
const PAY_URL = "https://invoice.stripe.test/i/PAY-URL-MARKER";

interface Recorded {
  method: string;
  path: string;
  params: URLSearchParams;
  raw: string;
}
/** How one matching request is answered instead. */
type Failure = number | "drop" | "hang" | "missing" | "garbage";

const stripe = {
  requests: [] as Recorded[],
  /** "customer status" -> the list Stripe answers with. */
  invoices: new Map<string, { data: Row[]; has_more: boolean }>(),
  subs: new Map<string, { status: string; period?: number; customer?: string; metadata?: { organizationId: string }; flip?: boolean }>(),
  fail: [] as Array<{ match: (r: Recorded) => boolean; how: Failure }>,
  holds: [] as Array<{ match: (r: Recorded) => boolean; arrive: (release: () => void) => void }>,
};

/** Holds the next matching request. Its answer is taken on arrival, so it can go stale. */
function hold(match: (r: Recorded) => boolean): Promise<() => void> {
  return new Promise((arrive) => stripe.holds.push({ match, arrive }));
}

const subJson = (id: string) => {
  const s = stripe.subs.get(id)!;
  // `flip` changes the state on every read, so that it never settles.
  if (s.flip) s.period = (s.period ?? 1_900_000_000) + 1;
  return {
    id,
    object: "subscription",
    status: s.status,
    created: 1_800_000_000,
    current_period_end: s.period ?? 1_900_000_000,
    cancellation_details: { comment: null },
    items: { object: "list", data: [] },
    ...(s.customer && { customer: s.customer, metadata: s.metadata }),
  };
};

function answerFor(r: Recorded): [number, unknown] {
  const missing: [number, unknown] = [
    404,
    { error: { type: "invalid_request_error", code: "resource_missing", message: `${MARKER} no such customer` } },
  ];
  if (r.path === "/v1/invoices" && r.method === "GET") {
    const key = `${r.params.get("customer")} ${r.params.get("status")}`;
    const list = stripe.invoices.get(key) ?? { data: [], has_more: false };
    return [200, { object: "list", ...list }];
  }
  const sub = /^\/v1\/subscriptions\/([^/]+)$/.exec(r.path);
  if (sub) return stripe.subs.has(sub[1]) ? [200, subJson(sub[1])] : missing;
  if (r.path === "/v1/billing_portal/sessions") {
    return [200, { id: "bps_1", object: "billing_portal.session", url: "https://portal.stripe.test/session" }];
  }
  const customer = r.params.get("customer");
  if (r.path === "/v1/subscriptions" && customer && [...stripe.subs.values()].some((s) => s.customer === customer)) {
    const ids = [...stripe.subs].filter(([, s]) => s.customer === customer).map(([id]) => id);
    return [200, { object: "list", data: ids.map(subJson), has_more: false }];
  }
  if (r.method === "GET" && ["/v1/subscriptions", "/v1/checkout/sessions"].includes(r.path)) {
    // The page made by an earlier request is open.
    const made = r.path !== "/v1/subscriptions" && stripe.requests.some((q) => q.method === "POST" && q.path === r.path);
    const data = made ? [{ id: "cs_1", created: 1, mode: "subscription", url: "https://checkout.stripe.test/s" }] : [];
    return [200, { object: "list", data, has_more: false }];
  }
  if (r.path === "/v1/checkout/sessions") return [200, { id: "cs_1", url: "https://checkout.stripe.test/s" }];
  if (r.path === "/v1/setup_intents") return [200, { id: "seti_1", client_secret: "seti_secret" }];
  if (r.path === "/v1/payment_intents") {
    // Paid as asked, so that a top-up's control case adds its credit (CAL-091).
    const amount = Number(r.params.get("amount"));
    const metadata = Object.fromEntries(
      ["organizationId", "kind", "topupId"].map((k) => [k, r.params.get(`metadata[${k}]`)])
    );
    return [200, { id: "pi_1", status: "succeeded", currency: "usd", amount_received: amount, metadata }];
  }
  if (/^\/v1\/payment_methods\/[^/]+\/attach$/.test(r.path)) return [200, { id: "pm_1" }];
  if (/^\/v1\/customers(\/[^/]+)?$/.test(r.path)) return [200, { id: "cus_new" }];
  if (r.path === "/v1/subscription_items") return [200, { id: "si_1", object: "subscription_item" }];
  const invoice = /^\/v1\/invoices\/([^/]+)$/.exec(r.path);
  if (invoice) return [200, { id: invoice[1], object: "invoice", status: "open", subscription: null }];
  return missing;
}

const fakeStripe = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    const url = new URL(req.url ?? "/", "http://stripe");
    const method = req.method ?? "GET";
    const raw = method === "GET" || method === "DELETE" ? url.search : body;
    const recorded = { method, path: url.pathname, params: new URLSearchParams(raw), raw: `${req.url} ${body}` };
    stripe.requests.push(recorded);

    const send = (status: number, text: string) => {
      if (res.destroyed) return;
      // No retry on our say-so, so that failures are quick; timeouts still retry.
      res.writeHead(status, { "content-type": "application/json", "request-id": "req_1", "stripe-should-retry": "false" });
      res.end(text);
    };
    const failure = stripe.fail.find((f) => f.match(recorded))?.how;
    if (failure === "hang") return;
    if (failure === "drop") return void req.socket.destroy();
    if (failure === "garbage") return send(200, "<html>bad gateway</html>");
    if (failure === "missing") {
      return send(404, JSON.stringify({ error: { type: "invalid_request_error", code: "resource_missing", message: MARKER } }));
    }
    if (failure) {
      const type = failure === 401 ? "invalid_request_error" : "api_error";
      return send(failure, JSON.stringify({ error: { type, message: `${MARKER} ${PAY_URL} owner@customer.test` } }));
    }

    const [status, json] = answerFor(recorded);
    const text = JSON.stringify(json);
    const i = stripe.holds.findIndex((x) => x.match(recorded));
    if (i < 0) return send(status, text);
    const [held] = stripe.holds.splice(i, 1);
    held.arrive(() => send(status, text));
  });
});

const calls = () => stripe.requests.map((r) => `${r.method} ${r.path}`);
const isSubRead = (r: Recorded) => r.method === "GET" && r.path.startsWith("/v1/subscriptions/");

// ---------------------------------------------------------------------------
// Sister services are recorded, never reached.
// ---------------------------------------------------------------------------
const outbound: Array<{ url: string; body: Row }> = [];
const realFetch = globalThis.fetch;
vi.stubGlobal("fetch", async (input: any, init?: any) => {
  const url = String(input);
  if (!/^http:\/\/(calling|notification)\.test/.test(url)) return realFetch(input, init);
  outbound.push({ url, body: JSON.parse(init?.body ?? "{}") });
  return new Response(JSON.stringify({ phoneNumber: "+15550000000" }), { status: 200 });
});
const numberCalls = () => outbound.filter((o) => /provision|release/.test(o.url));

// ---------------------------------------------------------------------------
// App, logs, organisations
// ---------------------------------------------------------------------------
let server: http.Server;
let port = 0;
const spies: ReturnType<typeof vi.spyOn>[] = [];
/** Set by a test that is meant to write to Stripe (webhooks, the controls). */
let writesExpected = false;

beforeAll(async () => {
  await new Promise<void>((r) => fakeStripe.listen(0, "127.0.0.1", () => r()));
  h.stripePort = (fakeStripe.address() as AddressInfo).port;
  server = createApp().listen(0, "127.0.0.1");
  await new Promise<void>((r) => server.once("listening", () => r()));
  port = (server.address() as AddressInfo).port;
  for (const m of ["log", "warn", "error", "info", "debug"] as const) {
    spies.push(vi.spyOn(console, m).mockImplementation(() => undefined));
  }
});
afterAll(() => {
  server.closeAllConnections();
  server.close();
  fakeStripe.closeAllConnections();
  fakeStripe.close();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

beforeEach(() => {
  db.reset();
  stripe.requests.length = 0;
  stripe.invoices.clear();
  stripe.subs.clear();
  stripe.fail.length = 0;
  stripe.holds.length = 0;
  outbound.length = 0;
  writesExpected = false;
  h.stripeKey = "sk_test_dummy";
  h.session = null;
  Object.values(h.log).forEach((f) => f.mockClear());
  spies.forEach((s) => s.mockClear());
  process.env.CALLING_SERVICE_URL = "http://calling.test";
  process.env.STRIPE_METER_CALL_MINUTES = "price_calls";
});

// Criterion 4: whatever happened above, the only thing written to Stripe by
// owed, portal or sync is the portal session.
afterEach(() => {
  if (writesExpected) return;
  const written = calls().filter((c) => !c.startsWith("GET ") && c !== "POST /v1/billing_portal/sessions");
  expect(written).toEqual([]);
});

let orgNo = 0;
interface OrgOptions {
  status?: string;
  role?: string;
  marked?: boolean;
  /** Stored Stripe customer of the subscription; `false` for no subscription row. */
  subCustomer?: string | null | false;
  provCustomer?: string | null | false;
  subscriptionId?: string | null;
}

/** A new organisation each time: the limiter keeps counts between tests. */
function org(options: OrgOptions = {}) {
  const id = `org${++orgNo}`;
  const {
    status = "PAST_DUE",
    role = "ADMIN",
    marked = false,
    subCustomer = `cus_sub_${id}`,
    provCustomer = `cus_prov_${id}`,
    subscriptionId = `sub_${id}`,
  } = options;
  db.seed("organization", {
    id,
    name: `Org ${id}`,
    status,
    gdprDeletedAt: marked ? new Date("2026-12-25T00:00:00Z") : null,
    vapiPhoneNumberId: null,
  });
  db.seed("user", {
    id: `u-${id}`,
    organizationId: id,
    role,
    email: `owner@${id}.test`,
    name: "Owner",
    tokenVersion: 0,
    emailVerified: true,
  });
  if (subCustomer !== false) {
    db.seed("subscription", {
      id: `dbsub-${id}`,
      organizationId: id,
      planId: "plan_pro",
      status: "PAST_DUE",
      stripeCustomerId: subCustomer,
      stripeSubscriptionId: subscriptionId,
    });
    if (subscriptionId) stripe.subs.set(subscriptionId, { status: "past_due" });
  }
  if (provCustomer !== false) {
    db.seed("tenantProvisioning", {
      id: `prov-${id}`,
      organizationId: id,
      stripeCustomerId: provCustomer,
      defaultPaymentMethodId: "pm_1",
    });
  }
  const token = jwt.sign(
    { userId: `u-${id}`, organizationId: id, email: `owner@${id}.test`, role, tokenVersion: 0 },
    SECRET,
    { expiresIn: 600 }
  );
  return { id, token, userId: `u-${id}`, sub: `sub_${id}`, cusSub: `cus_sub_${id}`, cusProv: `cus_prov_${id}` };
}
type Org = ReturnType<typeof org>;

interface Answer {
  status: number;
  body: any;
  headers: http.IncomingHttpHeaders;
}

/** Plain `http`, because `fetch` refuses a body on a GET. */
function send(
  method: string,
  path: string,
  token?: string,
  extra: { body?: unknown; headers?: Record<string, string> } = {}
): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const body = extra.body === undefined ? undefined : JSON.stringify(extra.body);
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        method,
        path,
        headers: {
          ...(token ? { authorization: `Bearer ${token}` } : {}),
          ...(body ? { "content-type": "application/json", "content-length": String(Buffer.byteLength(body)) } : {}),
          ...extra.headers,
        },
      },
      (res) => {
        let text = "";
        res.on("data", (c) => (text += c));
        res.on("end", () => {
          let parsed: unknown = text;
          try {
            parsed = JSON.parse(text);
          } catch {
            // not JSON
          }
          resolve({ status: res.statusCode ?? 0, body: parsed, headers: res.headers });
        });
      }
    );
    req.on("error", reject);
    req.end(body);
  });
}

const owed = (o: Org) => send("GET", "/api/billing/owed", o.token);
const portal = (o: Org) => send("POST", "/api/billing/portal", o.token);
const sync = (o: Org) => send("POST", "/api/billing/sync", o.token);
const ROUTES = { owed, portal, sync };

const orgStatus = (o: Org) => db.row("organization", o.id)!.status;
const subStatus = (o: Org) => db.row("subscription", `dbsub-${o.id}`)!.status;

const invoice = (id: string, created: number, extra: Row = {}): Row => ({
  id,
  object: "invoice",
  number: `N-${id}`,
  status: "open",
  amount_remaining: 4900,
  currency: "usd",
  created,
  due_date: null,
  hosted_invoice_url: `${PAY_URL}/${id}`,
  ...extra,
});
const owes = (customer: string, status: "open" | "uncollectible", data: Row[], has_more = false) =>
  stripe.invoices.set(`${customer} ${status}`, { data, has_more });

const everythingLogged = () =>
  [...spies.flatMap((s) => s.mock.calls), ...Object.values(h.log).flatMap((f) => f.mock.calls)]
    .map((args) => inspect(args, { depth: 10 }))
    .join("\n");

function expectCleanLogs() {
  const text = everythingLogged();
  for (const secret of [MARKER, "PAY-URL-MARKER", "invoice.stripe.test", "sk_test_dummy"]) {
    expect(text).not.toContain(secret);
  }
  expect(text).not.toMatch(/[\w.+-]+@[\w-]+\.\w+/);
  // Never an error object: a Stripe one holds its request and message (CAL-073).
  const holdsError = (v: unknown, depth = 0): boolean =>
    v instanceof Error ||
    (depth < 3 && typeof v === "object" && v !== null && Object.values(v).some((x) => holdsError(x, depth + 1)));
  const logged = [...spies.flatMap((s) => s.mock.calls), ...Object.values(h.log).flatMap((f) => f.mock.calls)];
  expect(logged.flat().some((v) => holdsError(v))).toBe(false);
}

const UNAVAILABLE = { error: "BILLING_PROVIDER_UNAVAILABLE" };

// ---------------------------------------------------------------------------
// Who gets in (criteria 1, 6, 7)
// ---------------------------------------------------------------------------
const STATUSES = ["TRIAL", "ACTIVE", "PAUSED_NO_CREDIT", "PAST_DUE", "SUSPENDED", "CANCELED"];
const ROLES = ["ADMIN", "MEMBER", "VIEWER"];
const matrix = (["owed", "portal", "sync"] as const).flatMap((route) =>
  STATUSES.flatMap((status) =>
    ROLES.flatMap((role) => [false, true].map((marked) => ({ route, status, role, marked })))
  )
);

describe.each(matrix)("$route: $status $role, marked=$marked", ({ route, status, role, marked }) => {
  const blocked = marked || status === "SUSPENDED" || status === "CANCELED";
  const expected = blocked ? 402 : role === "ADMIN" ? 200 : 403;

  it(`answers ${expected}`, async () => {
    const o = org({ status, role, marked });
    const before = db.snapshot();

    const res = await ROUTES[route](o);

    expect(res.status).toBe(expected);
    if (expected === 200) {
      expect(stripe.requests.length).toBeGreaterThan(0);
      return;
    }
    if (expected === 402) {
      // A marked organisation reads as CANCELED, whatever is stored.
      expect(res.body.status).toBe(marked ? "CANCELED" : status);
    }
    expect(res.body).not.toHaveProperty("invoices");
    expect(res.body).not.toHaveProperty("url");
    expect(stripe.requests).toEqual([]);
    expect(outbound).toEqual([]);
    expect(db.writes).toEqual([]);
    expect(db.snapshot()).toEqual(before);
  });
});

describe.each(["owed", "portal", "sync"] as const)("%s: the session", (route) => {
  it("answers 401 without a token, with a revoked one and with one naming another organisation", async () => {
    const victim = org();
    const o = org();
    const forged = (claims: Row) =>
      jwt.sign(
        { userId: o.userId, organizationId: o.id, role: "ADMIN", tokenVersion: 0, ...claims },
        SECRET,
        { expiresIn: 600 }
      );
    for (const token of [undefined, forged({ tokenVersion: 1 }), forged({ organizationId: victim.id })]) {
      const res = await ROUTES[route]({ ...o, token: token as string });
      expect(res.status).toBe(401);
    }
    expect(stripe.requests).toEqual([]);
  });

  it("answers 503 and asks Stripe nothing when the session can't be checked", async () => {
    const o = org();
    db.failOnce("user", "findUnique");
    expect((await ROUTES[route](o)).status).toBe(503);
    expect(stripe.requests).toEqual([]);
  });
});

// The real session check reports a marked organisation as CANCELED. The gate also
// looks at `deletionRequested`, so that admitting CANCELED one day can't let it in.
it.each(["owed", "portal", "sync"] as const)("%s: an overdue admin without a verified email can still pay", async (route) => {
  const o = org();
  await prisma.user.update({ where: { id: o.userId }, data: { emailVerified: false } });
  expect((await ROUTES[route](o)).status).toBe(200);
});

it("authenticateBilling refuses an organisation being deleted even if reported PAST_DUE", async () => {
  const o = org();
  h.session = {
    ok: true,
    user: { userId: o.userId, organizationId: o.id, role: "ADMIN", email: "", tokenVersion: 0 },
    emailVerified: true,
    orgStatus: "PAST_DUE",
    deletionRequested: true,
  };
  for (const route of Object.values(ROUTES)) expect((await route(o)).status).toBe(402);
  expect(stripe.requests).toEqual([]);
  expect(typeof authenticateBilling).toBe("function");
});

// ---------------------------------------------------------------------------
// GET /owed (criterion 2)
// ---------------------------------------------------------------------------
describe("GET /owed", () => {
  it("lists open and uncollectible invoices of both customers, oldest first", async () => {
    const o = org();
    owes(o.cusSub, "open", [
      invoice("in_3", 1_700_000_300, { due_date: 1_700_900_000 }),
      invoice("in_zero", 1_700_000_050, { amount_remaining: 0 }),
    ]);
    owes(o.cusSub, "uncollectible", [invoice("in_1", 1_700_000_100, { status: "uncollectible" })]);
    owes(o.cusProv, "open", [
      invoice("in_2", 1_700_000_200, { number: null, hosted_invoice_url: null, amount_remaining: 1, currency: "eur" }),
    ]);
    owes(o.cusProv, "uncollectible", [invoice("in_4", 1_700_000_400, { status: "uncollectible" })]);
    const before = db.snapshot();

    const res = await owed(o);

    expect(res.status).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.body.hasMore).toBe(false);
    expect(res.body.invoices.map((i: Row) => i.id)).toEqual(["in_1", "in_2", "in_3", "in_4"]);
    expect(res.body.invoices[1]).toEqual({
      id: "in_2",
      number: null,
      status: "open",
      amountRemaining: 1,
      currency: "eur",
      createdAt: new Date(1_700_000_200_000).toISOString(),
      dueAt: null,
      payUrl: null,
    });
    // An invoice Stripe has given up on can still be paid.
    expect(res.body.invoices[0].payUrl).toBe(`${PAY_URL}/in_1`);
    expect(res.body.invoices[2]).toMatchObject({
      number: "N-in_3",
      amountRemaining: 4900,
      dueAt: new Date(1_700_900_000_000).toISOString(),
      payUrl: `${PAY_URL}/in_3`,
    });

    expect(calls()).toEqual(Array(4).fill("GET /v1/invoices"));
    expect(stripe.requests.map((r) => [...r.params].sort().join()).sort()).toEqual(
      [o.cusProv, o.cusSub]
        .flatMap((c) => ["open", "uncollectible"].map((s) => `customer,${c},limit,100,status,${s}`))
        .sort()
    );
    expect(db.snapshot()).toEqual(before);
    expect(db.writes).toEqual([]);
    expect(outbound).toEqual([]);
    expectCleanLogs();
  });

  it("lists a customer stored in both places once", async () => {
    const o = org({ subCustomer: "cus_same", provCustomer: "cus_same" });
    owes("cus_same", "open", [invoice("in_1", 1)]);

    const res = await owed(o);

    expect(res.body.invoices.map((i: Row) => i.id)).toEqual(["in_1"]);
    expect(stripe.requests).toHaveLength(2);
  });

  it.each<[string, OrgOptions, "cusSub" | "cusProv"]>([
    ["only a subscription", { provCustomer: false }, "cusSub"],
    ["only a top-up customer", { subCustomer: false }, "cusProv"],
    ["a subscription without a customer", { subCustomer: null }, "cusProv"],
    ["an empty stored customer", { subCustomer: "" }, "cusProv"],
  ])("with %s, asks about that customer only", async (_name, options, which) => {
    const o = org(options);
    owes(o[which], "open", [invoice("in_1", 1)]);

    const res = await owed(o);

    expect(res.body.invoices).toHaveLength(1);
    expect(stripe.requests.map((r) => r.params.get("customer"))).toEqual([o[which], o[which]]);
  });

  it.each<[string, OrgOptions]>([
    ["no rows", { subCustomer: false, provCustomer: false }],
    ["rows without a customer", { subCustomer: null, provCustomer: "" }],
  ])("with %s: an empty list and no Stripe request", async (_name, options) => {
    org(); // Another organisation's rows come first: they must not be picked up.
    const o = org(options);

    const res = await owed(o);

    expect(res).toMatchObject({ status: 200, body: { invoices: [], hasMore: false } });
    expect(stripe.requests).toEqual([]);
  });

  it.each([
    ["sub", "open"],
    ["sub", "uncollectible"],
    ["prov", "open"],
    ["prov", "uncollectible"],
  ] as const)("says hasMore when Stripe has more of the %s customer's %s invoices", async (which, status) => {
    const o = org();
    owes(which === "sub" ? o.cusSub : o.cusProv, status, [invoice("in_1", 1)], true);

    const res = await owed(o);

    expect(res.body.hasMore).toBe(true);
    // No paging loop.
    expect(stripe.requests).toHaveLength(4);
  });

  const lists = (["sub", "prov"] as const).flatMap((which) =>
    (["open", "uncollectible"] as const).map((status) => [which, status] as const)
  );
  const failures: Failure[] = [500, 401, 429, "missing", "drop", "garbage"];

  it.each(lists.flatMap(([which, status]) => failures.map((how) => [which, status, how] as const)))(
    "502 and no partial list when the %s customer's %s list fails with %s",
    async (which, status, how) => {
      const o = org();
      for (const [w, s] of lists) owes(w === "sub" ? o.cusSub : o.cusProv, s, [invoice(`in_${w}_${s}`, 1)]);
      const customer = which === "sub" ? o.cusSub : o.cusProv;
      stripe.fail.push({
        match: (r) => r.params.get("customer") === customer && r.params.get("status") === status,
        how,
      });

      const res = await owed(o);

      expect(res.status).toBe(502);
      expect(res.body).toEqual(UNAVAILABLE);
      expectCleanLogs();
      // Still diagnosable.
      expect(everythingLogged()).toContain(o.id);
    }
  );

  it("502, never 'nothing owed', when every list says there is no such customer", async () => {
    const o = org();
    stripe.fail.push({ match: () => true, how: "missing" });
    expect(await owed(o)).toMatchObject({ status: 502, body: UNAVAILABLE });
    expectCleanLogs();
  });

  // Real time: two attempts of 5 seconds each. The frontend gives up after 15.
  it("502 after a timeout and one retry when a list is slow, within 15 seconds", async () => {
    const o = org();
    owes(o.cusSub, "open", [invoice("in_1", 1)]);
    const slow = (r: Recorded) => r.params.get("customer") === o.cusProv && r.params.get("status") === "open";
    stripe.fail.push({ match: slow, how: "hang" });
    const started = Date.now();

    const res = await owed(o);

    const took = Date.now() - started;
    expect(res).toMatchObject({ status: 502, body: UNAVAILABLE });
    expect(stripe.requests.filter(slow)).toHaveLength(2);
    expect(took).toBeGreaterThanOrEqual(9_500);
    expect(took).toBeLessThan(15_000);
    expectCleanLogs();
  }, 25_000);

  it("502 without a Stripe key", async () => {
    const o = org();
    h.stripeKey = "";
    expect(await owed(o)).toMatchObject({ status: 502, body: UNAVAILABLE });
    expect(stripe.requests).toEqual([]);
  });

  it.each(["subscription", "tenantProvisioning"])("502 when the %s row can't be read", async (model) => {
    const o = org();
    db.failOnce(model, "findUnique");
    expect(await owed(o)).toMatchObject({ status: 502, body: UNAVAILABLE });
    expect(stripe.requests).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Another organisation (criterion 2, rule 1)
// ---------------------------------------------------------------------------
describe("naming another organisation changes nothing", () => {
  function victimAndCaller() {
    // Seeded first: a query without its `where` would find the victim's rows.
    const a = org({ status: "ACTIVE" });
    const b = org();
    owes(a.cusSub, "open", [invoice("in_a_sub", 1)]);
    owes(a.cusProv, "open", [invoice("in_a_prov", 2)]);
    owes(b.cusSub, "open", [invoice("in_b_sub", 3)]);
    owes(b.cusProv, "open", [invoice("in_b_prov", 4)]);
    const names: Row = {
      organizationId: a.id,
      orgId: a.id,
      customer: a.cusSub,
      customerId: a.cusSub,
      stripeCustomerId: a.cusSub,
      stripeSubscriptionId: a.sub,
      subscriptionId: a.sub,
    };
    const extra = {
      query: `?${new URLSearchParams(names)}`,
      body: names,
      headers: {
        "x-organization-id": a.id,
        "x-org-id": a.id,
        "x-tenant-id": a.id,
        "x-stripe-customer-id": a.cusSub,
      },
    };
    return { a, b, extra };
  }
  const expectNothingOfA = (a: Org) => {
    const sent = stripe.requests.map((r) => r.raw).join("\n");
    for (const id of [a.cusSub, a.cusProv, a.sub]) expect(sent).not.toContain(id);
  };

  it("owed returns only the caller's invoices", async () => {
    const { a, b, extra } = victimAndCaller();

    const res = await send("GET", `/api/billing/owed${extra.query}`, b.token, extra);

    expect(res.body.invoices.map((i: Row) => i.id)).toEqual(["in_b_sub", "in_b_prov"]);
    expect(stripe.requests).toHaveLength(4);
    expectNothingOfA(a);
  });

  it.each([
    ["the subscription's", {}, "cusSub"],
    ["the top-up", { subCustomer: false }, "cusProv"],
  ] as const)("portal opens %s customer of the caller", async (_name, options, which) => {
    const a = org({ status: "ACTIVE" });
    const b = org(options);
    const res = await send("POST", `/api/billing/portal?organizationId=${a.id}&customer=${a.cusSub}`, b.token, {
      body: { organizationId: a.id, customer: a.cusSub, return_url: "https://evil.test" },
      headers: { "x-organization-id": a.id },
    });

    expect(res.status).toBe(200);
    expect(stripe.requests).toHaveLength(1);
    expect(stripe.requests[0].params.get("customer")).toBe(b[which]);
    expect(stripe.requests[0].params.get("return_url")).toBe("http://app.test/billing");
    expectNothingOfA(a);
  });

  it("portal answers 400 rather than open another organisation's customer", async () => {
    org();
    const b = org({ subCustomer: false, provCustomer: false });
    expect((await portal(b)).status).toBe(400);
    expect(stripe.requests).toEqual([]);
  });

  it("sync re-reads and changes only the caller's", async () => {
    const { a, b, extra } = victimAndCaller();
    stripe.subs.get(a.sub)!.status = "canceled";
    stripe.subs.get(b.sub)!.status = "active";
    const beforeA = [db.row("organization", a.id), db.row("subscription", `dbsub-${a.id}`)];

    const res = await send("POST", `/api/billing/sync${extra.query}`, b.token, extra);

    expect(res.body).toEqual({ synced: true, orgStatus: "ACTIVE" });
    expect(orgStatus(b)).toBe("ACTIVE");
    expect([db.row("organization", a.id), db.row("subscription", `dbsub-${a.id}`)]).toEqual(beforeA);
    expect(db.rows("auditLog").map((r) => r.organizationId)).toEqual([b.id]);
    expectNothingOfA(a);
  });

  it("sync with no subscription of its own reads nobody else's", async () => {
    org({ status: "ACTIVE" });
    const b = org({ subCustomer: false });
    expect((await sync(b)).body).toEqual({ synced: false, orgStatus: "PAST_DUE" });
    expect(stripe.requests).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// POST /portal (criterion 3, CAL-101)
// ---------------------------------------------------------------------------
describe("POST /portal", () => {
  describe.each(["ACTIVE", "TRIAL", "PAST_DUE"])("in %s", (status) => {
    it.each<[string, OrgOptions, "cusSub" | "cusProv"]>([
      ["the subscription's customer first", {}, "cusSub"],
      ["the top-up customer without a subscription", { subCustomer: false }, "cusProv"],
      ["the top-up customer when the subscription has none", { subCustomer: null }, "cusProv"],
      ["the top-up customer when the stored one is empty", { subCustomer: "" }, "cusProv"],
    ])("uses %s", async (_name, options, which) => {
      const o = org({ ...options, status });
      const before = db.snapshot();

      const res = await portal(o);

      expect(res).toMatchObject({ status: 200, body: { url: "https://portal.stripe.test/session" } });
      expect(calls()).toEqual(["POST /v1/billing_portal/sessions"]);
      expect(Object.fromEntries(stripe.requests[0].params)).toEqual({
        customer: o[which],
        return_url: "http://app.test/billing",
      });
      expect(db.snapshot()).toEqual(before);
      expect(outbound).toEqual([]);
    });

    it.each<[string, OrgOptions]>([
      ["no rows", { subCustomer: false, provCustomer: false }],
      ["rows without a customer", { subCustomer: null, provCustomer: null }],
    ])("answers 400 with %s", async (_name, options) => {
      const o = org({ ...options, status });
      expect(await portal(o)).toMatchObject({ status: 400, body: { error: "No Stripe customer on file" } });
      expect(stripe.requests).toEqual([]);
    });
  });

  it.each<[string, Failure]>([
    ["Stripe fails", 500],
    ["there is no such customer", "missing"],
  ])("500 without Stripe's text when %s", async (_name, how) => {
    const o = org();
    stripe.fail.push({ match: () => true, how });

    const res = await portal(o);

    expect(res.status).toBe(500);
    expect(JSON.stringify(res.body)).not.toContain(MARKER);
    expect(JSON.stringify(res.body)).not.toContain("portal.stripe.test");
    expect(everythingLogged()).toContain("/api/billing/portal");
    expectCleanLogs();
  });
});

// ---------------------------------------------------------------------------
// POST /sync (criteria 10, 11)
// ---------------------------------------------------------------------------
/** Stripe's status, then the organisation's after sync from each of OPEN. */
const OPEN = ["TRIAL", "ACTIVE", "PAUSED_NO_CREDIT", "PAST_DUE"];
const SYNC: [string, string[]][] = [
  ["active", ["ACTIVE", "ACTIVE", "PAUSED_NO_CREDIT", "ACTIVE"]],
  ["trialing", ["TRIAL", "ACTIVE", "PAUSED_NO_CREDIT", "PAST_DUE"]],
  ["past_due", ["PAST_DUE", "PAST_DUE", "PAUSED_NO_CREDIT", "PAST_DUE"]],
  ["unpaid", ["PAST_DUE", "PAST_DUE", "PAUSED_NO_CREDIT", "PAST_DUE"]],
  ["canceled", ["CANCELED", "CANCELED", "CANCELED", "CANCELED"]],
  ["incomplete", OPEN],
  ["incomplete_expired", OPEN],
  ["paused", OPEN],
];

describe.each(SYNC)("sync when Stripe says %s", (stripeStatus, expected) => {
  it.each(OPEN.map((from, i) => [from, expected[i]]))("organisation %s becomes %s", async (from, to) => {
    const o = org({ status: from });
    stripe.subs.get(o.sub)!.status = stripeStatus;
    const provisioning = db.rows("tenantProvisioning");

    const res = await sync(o);

    expect(res).toMatchObject({ status: 200, body: { synced: true, orgStatus: to } });
    expect(orgStatus(o)).toBe(to);
    expect(db.rows("auditLog")).toEqual(
      from === to
        ? []
        : [
            expect.objectContaining({
              action: "billing.sync",
              actorType: "TENANT",
              actorId: o.userId,
              organizationId: o.id,
              metadata: { from, to },
            }),
          ]
    );
    // It reads Stripe and nothing else: no metered item, no number, no claim.
    // A subscription that is over: also whether the customer has another (CAL-108).
    const reads = ["/v1/subscriptions", `/v1/subscriptions/${o.sub}`];
    expect(stripe.requests.every((r) => r.method === "GET" && reads.includes(r.path))).toBe(true);
    expect(stripe.requests.length).toBeGreaterThan(0);
    expect(outbound).toEqual([]);
    expect(db.rows("stripeWebhookEvent")).toEqual([]);
    expect(db.rows("tenantProvisioning")).toEqual(provisioning);
    expect(db.row("organization", o.id)!.onboardingStep).toBeUndefined();
  });
});

describe("POST /sync for a free trial (CAL-076)", () => {
  const trial = () => {
    const o = org({ subscriptionId: null });
    void (prisma as any).subscription.update({ where: { id: `dbsub-${o.id}` }, data: { status: "TRIALING" } });
    return o;
  };

  it("paid, but the event never came: the account opens", async () => {
    const o = trial();
    stripe.subs.set("sub_paid", { status: "active", customer: `cus_sub_${o.id}`, metadata: { organizationId: o.id } });
    expect(await sync(o)).toMatchObject({ status: 200, body: { synced: true, orgStatus: "ACTIVE" } });
    expect(subStatus(o)).toBe("ACTIVE");
    expect(db.rows("auditLog").map((r) => r.action)).toContain("billing.sync");
  });

  it("not paid: stays paused", async () => {
    const o = trial();
    expect(await sync(o)).toMatchObject({ status: 200, body: { synced: false, orgStatus: "PAST_DUE" } });
  });
});

describe("POST /sync", () => {
  it.each(["past_due", "unpaid"])("never writes the row of an organisation that stays PAST_DUE (%s)", async (status) => {
    // A write would move `updatedAt`, from which the 14 days are counted.
    const o = org();
    stripe.subs.get(o.sub)!.status = status;
    const client = prisma as any;
    const real = client.organization;
    const written: number[] = [];
    client.organization = {
      findUnique: real.findUnique,
      updateMany: async (args: Row) => {
        const result = await real.updateMany(args);
        written.push(result.count);
        return result;
      },
    };
    try {
      expect((await sync(o)).status).toBe(200);
    } finally {
      delete client.organization;
    }
    expect(written.length).toBeGreaterThan(0);
    expect(written.every((count) => count === 0)).toBe(true);
  });

  it.each<[string, OrgOptions]>([
    ["no subscription row", { subCustomer: false }],
    ["no Stripe subscription", { subscriptionId: null }],
  ])("does nothing with %s", async (_name, options) => {
    const o = org(options);
    const before = db.snapshot();

    const res = await sync(o);

    expect(res).toMatchObject({ status: 200, body: { synced: false, orgStatus: "PAST_DUE" } });
    expect(stripe.requests).toEqual([]);
    expect(db.writes).toEqual([]);
    expect(db.snapshot()).toEqual(before);
  });

  it("lets the organisation back into a normal route (criterion 10)", async () => {
    const o = org();
    stripe.subs.get(o.sub)!.status = "active";
    expect((await send("GET", "/api/billing/credits", o.token)).status).toBe(402);
    await sync(o);
    expect((await send("GET", "/api/billing/credits", o.token)).status).toBe(200);
    expect(subStatus(o)).toBe("ACTIVE");
  });

  // Suspended after the gate let the request in.
  it.each(["active", "trialing", "past_due", "canceled"])(
    "leaves a suspension saved while Stripe answers (%s)",
    async (stripeStatus) => {
      const o = org();
      stripe.subs.get(o.sub)!.status = stripeStatus;
      const held = hold(isSubRead);
      const answer = sync(o);
      const release = await held;
      await (prisma as any).organization.update({ where: { id: o.id }, data: { status: "SUSPENDED" } });
      release();

      expect(await answer).toMatchObject({ status: 200, body: { orgStatus: "SUSPENDED" } });
      expect(orgStatus(o)).toBe("SUSPENDED");
      expect(outbound).toEqual([]);
    }
  );

  it("twice at once: both succeed and the organisation is ACTIVE", async () => {
    const o = org();
    stripe.subs.get(o.sub)!.status = "active";

    const [one, two] = await Promise.all([sync(o), sync(o)]);

    expect([one.status, two.status]).toEqual([200, 200]);
    expect([one.body.orgStatus, two.body.orgStatus]).toEqual(["ACTIVE", "ACTIVE"]);
    expect(orgStatus(o)).toBe("ACTIVE");
    expect(subStatus(o)).toBe("ACTIVE");
    expect(outbound).toEqual([]);
  });

  it.each<[string, (o: Org) => void]>([
    ["Stripe fails", () => stripe.fail.push({ match: () => true, how: 500 })],
    ["Stripe rejects the key", () => stripe.fail.push({ match: () => true, how: 401 })],
    ["Stripe has no such subscription", (o) => stripe.subs.delete(o.sub)],
    ["Stripe drops the connection", () => stripe.fail.push({ match: () => true, how: "drop" })],
    ["there is no Stripe key", () => (h.stripeKey = "")],
    ["the subscription row can't be read", () => db.failOnce("subscription", "findUnique")],
    ["the organisation can't be read", () => db.failOnce("organization", "findUnique")],
    ["the row can't be written", () => db.failOnce("subscription", "updateMany")],
  ])("502 when %s", async (_name, arrange) => {
    const o = org();
    stripe.subs.get(o.sub)!.status = "active";
    arrange(o);

    const res = await sync(o);

    expect(res.status).toBe(502);
    expect(res.body).toEqual(UNAVAILABLE);
    expect(orgStatus(o)).toBe("PAST_DUE");
    expect(db.rows("auditLog")).toEqual([]);
    expect(outbound).toEqual([]);
    expectCleanLogs();
  }, 15_000);

  it("502 when the subscription doesn't settle", async () => {
    const o = org();
    stripe.subs.set(o.sub, { status: "past_due", flip: true });
    expect(await sync(o)).toMatchObject({ status: 502, body: UNAVAILABLE });
    expectCleanLogs();
  });
});

// ---------------------------------------------------------------------------
// Signed webhooks, alone and together with sync
// ---------------------------------------------------------------------------
const signer = new Stripe("sk_test_dummy", { apiVersion: "2024-06-20" as any });
let eventNo = 0;

async function deliver(type: string, object: Row) {
  writesExpected = true; // the webhook attaches metered items
  const payload = JSON.stringify({ id: `evt_${++eventNo}`, object: "event", type, data: { object } });
  const signature = signer.webhooks.generateTestHeaderString({ payload, secret: WEBHOOK_SECRET });
  const res = await realFetch(`http://127.0.0.1:${port}/api/billing/webhook`, {
    method: "POST",
    headers: { "content-type": "application/json", "stripe-signature": signature },
    body: payload,
  });
  await res.text();
  return res.status;
}

const subEvent = (o: Org, type: "created" | "updated" | "deleted", status = "active") =>
  deliver(`customer.subscription.${type}`, {
    id: o.sub,
    object: "subscription",
    status,
    current_period_end: 1_900_000_000,
    metadata: { organizationId: o.id },
  });
const checkoutEvent = (o: Org) =>
  deliver("checkout.session.completed", {
    object: "checkout.session",
    customer: o.cusSub,
    subscription: o.sub,
    metadata: { organizationId: o.id },
  });
const paymentFailed = (o: Org) =>
  deliver("invoice.payment_failed", { id: `in_${o.id}`, object: "invoice", customer: o.cusSub });
const settle = () => new Promise((r) => setTimeout(r, 40));
const attached = () => calls().filter((c) => c === "POST /v1/subscription_items");

describe("payment reaching us by webhook (criterion 9)", () => {
  it("the next request to a normal route is 200", async () => {
    const o = org();
    stripe.subs.get(o.sub)!.status = "active";
    expect((await send("GET", "/api/billing/credits", o.token)).status).toBe(402);

    expect(await subEvent(o, "updated")).toBe(200);

    expect((await send("GET", "/api/billing/credits", o.token)).status).toBe(200);
  });

  it("a webhook arriving while sync waits for Stripe still runs in full", async () => {
    const o = org();
    stripe.subs.get(o.sub)!.status = "active";
    const held = hold(isSubRead);
    const answer = sync(o);
    const release = await held;

    expect(await subEvent(o, "updated")).toBe(200);
    await settle();
    release();

    expect((await answer).body).toEqual({ synced: true, orgStatus: "ACTIVE" });
    expect(orgStatus(o)).toBe("ACTIVE");
    expect(attached()).toHaveLength(1);
    expect(numberCalls()).toHaveLength(1);
  });

  it("sync running while the webhook waits for Stripe leaves the event unclaimed by it", async () => {
    const o = org();
    stripe.subs.get(o.sub)!.status = "active";
    const held = hold(isSubRead);
    const event = subEvent(o, "updated");
    const release = await held;

    expect((await sync(o)).body).toEqual({ synced: true, orgStatus: "ACTIVE" });
    expect(numberCalls()).toEqual([]);
    release();

    expect(await event).toBe(200);
    await settle();
    expect(orgStatus(o)).toBe("ACTIVE");
    expect(attached()).toHaveLength(1);
    expect(numberCalls()).toHaveLength(1);
  });

  it("sync holding an out-of-date answer doesn't win over the webhook", async () => {
    const o = org();
    const held = hold(isSubRead); // the answer says past_due
    const answer = sync(o);
    const release = await held;
    stripe.subs.get(o.sub)!.status = "active";
    expect(await subEvent(o, "updated")).toBe(200);
    release();

    expect((await answer).status).toBe(200);
    expect(orgStatus(o)).toBe("ACTIVE");
    expect(subStatus(o)).toBe("ACTIVE");
  });

  it("a failed payment together with sync ends on Stripe's state", async () => {
    const o = org({ status: "ACTIVE" });
    stripe.subs.get(o.sub)!.status = "past_due";

    const [event, res] = await Promise.all([paymentFailed(o), sync(o)]);

    expect([event, res.status]).toEqual([200, 200]);
    expect(orgStatus(o)).toBe("PAST_DUE");
    expect(subStatus(o)).toBe("PAST_DUE");
  });
});

// ---------------------------------------------------------------------------
// A suspended organisation never leads to a phone number being bought (criterion 11)
// ---------------------------------------------------------------------------
describe("phone numbers", () => {
  const ways: [string, (o: Org) => Promise<unknown>][] = [
    ["a checkout", checkoutEvent],
    ["subscription.created", (o) => subEvent(o, "created")],
    ["subscription.updated", (o) => subEvent(o, "updated")],
  ];

  it.each(ways)("control: %s buys one for an overdue organisation that pays", async (_name, send) => {
    const o = org();
    stripe.subs.get(o.sub)!.status = "active";
    await send(o);
    await settle();
    expect(orgStatus(o)).toBe("ACTIVE");
    expect(numberCalls().map((c) => c.url)).toEqual(["http://calling.test/internal/numbers/provision"]);
  });

  it.each(ways)("%s buys none for a suspended organisation", async (_name, send) => {
    const o = org({ status: "SUSPENDED" });
    stripe.subs.get(o.sub)!.status = "active";
    await send(o);
    await settle();
    expect(orgStatus(o)).toBe("SUSPENDED");
    expect(numberCalls()).toEqual([]);
  });

  it.each(ways)("%s buys none when the suspension is saved while Stripe answers", async (_name, send) => {
    const o = org();
    stripe.subs.get(o.sub)!.status = "active";
    const held = hold(isSubRead);
    const done = send(o);
    const release = await held;
    await (prisma as any).organization.update({ where: { id: o.id }, data: { status: "SUSPENDED" } });
    release();
    await done;
    await settle();
    expect(orgStatus(o)).toBe("SUSPENDED");
    expect(numberCalls()).toEqual([]);
  });

  it("sync asks for none, and is refused outright for a suspended organisation", async () => {
    const paying = org();
    const suspended = org({ status: "SUSPENDED" });
    stripe.subs.get(paying.sub)!.status = "active";
    stripe.subs.get(suspended.sub)!.status = "active";

    expect((await sync(paying)).status).toBe(200);
    expect((await sync(suspended)).status).toBe(402);
    await settle();

    expect(outbound).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Limits
// ---------------------------------------------------------------------------
describe.each([
  ["owed", 30, owed],
  ["sync", 6, sync],
] as const)("%s limit", (_name, points, route) => {
  afterEach(() => vi.spyOn(Date, "now").mockRestore());

  it(`answers 429 after ${points} requests a minute per organisation, without asking Stripe`, async () => {
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const o = org();
    const other = org();

    for (let i = 0; i < points; i++) expect((await route(o)).status).toBe(200);
    stripe.requests.length = 0;
    const over = await route(o);

    expect(over.status).toBe(429);
    expect(over.body).toEqual({ error: "RATE_LIMITED", retryAfter: 60, scope: "org" });
    expect(over.headers["retry-after"]).toBe("60");
    expect(stripe.requests).toEqual([]);
    // Per organisation, and per route.
    expect((await route(other)).status).toBe(200);
    expect((await (route === owed ? sync : owed)(o)).status).toBe(200);
    expect((await portal(o)).status).toBe(200);

    now += 59_000;
    expect((await route(o)).status).toBe(429);
    now += 1_000;
    expect((await route(o)).status).toBe(200);
  });

  it("is shared by the organisation's admins", async () => {
    const o = org();
    const email = `second@${o.id}.test`;
    db.seed("user", { id: `a2-${o.id}`, organizationId: o.id, role: "ADMIN", email, tokenVersion: 0, emailVerified: true });
    const second = jwt.sign({ userId: `a2-${o.id}`, organizationId: o.id, email, role: "ADMIN", tokenVersion: 0 }, SECRET, { expiresIn: 600 });
    for (let i = 0; i < points; i++) expect((await route(o)).status).toBe(200);
    expect((await route({ ...o, token: second })).status).toBe(429);
  });

  it("is not used up by members", async () => {
    const o = org();
    db.seed("user", { id: `m-${o.id}`, organizationId: o.id, role: "MEMBER", tokenVersion: 0, emailVerified: true });
    const member = jwt.sign(
      { userId: `m-${o.id}`, organizationId: o.id, role: "MEMBER", tokenVersion: 0 },
      SECRET,
      { expiresIn: 600 }
    );
    for (let i = 0; i < points + 1; i++) expect((await route({ ...o, token: member })).status).toBe(403);
    expect((await route(o)).status).toBe(200);
  });
});

// ---------------------------------------------------------------------------
// Everything else stays closed to PAST_DUE (criteria 5, 12)
// ---------------------------------------------------------------------------
const PAYING = ["GET /owed", "POST /portal", "POST /sync"];
const routerRoutes = (billingRouter as unknown as { stack: Array<{ route?: { path: string; methods: Row } }> }).stack
  .flatMap((layer) =>
    layer.route ? Object.keys(layer.route.methods).map((m) => `${m.toUpperCase()} ${layer.route!.path}`) : []
  );
const CLOSED: [string, unknown][] = [
  ["POST /checkout", { planTier: "PRO" }],
  ["GET /credits", undefined],
  ["GET /spend-cap", undefined],
  ["GET /usage", undefined],
  ["POST /credits/setup-intent", {}],
  ["POST /credits/payment-method", { paymentMethodId: "pm_2" }],
  ["POST /credits/topup", { amountCents: 500, key: "3f2b8c1e-9d4a-4f6b-8a2e-1c7d5e9f0a3b" }],
];
// Work for an ACTIVE admin in planChange.test.ts (CAL-205).
const PLAN: [string, unknown][] = [
  ["GET /plan", undefined],
  ["POST /plan/preview", { planTier: "PRO" }],
  ["POST /plan/change", { planTier: "PRO", kind: "downgrade" }],
  ["POST /plan/keep", {}],
];

describe("the other billing routes", () => {
  it("are the ones listed here: a new route needs a decision", () => {
    expect(routerRoutes.sort()).toEqual([...PAYING, ...[...CLOSED, ...PLAN].map(([r]) => r)].sort());
  });

  const request = (route: string, body: unknown, o: Org) => {
    const [method, path] = route.split(" ");
    return send(method, `/api/billing${path}`, o.token, { body });
  };

  it.each([...CLOSED, ...PLAN])("%s answers a PAST_DUE admin 402 without a Stripe request", async (route, body) => {
    db.seed("plan", { id: "plan_pro", tier: "PRO", stripePriceId: "price_pro" });
    const o = org();
    const before = db.snapshot();

    const res = await request(route, body, o);

    expect(res).toMatchObject({ status: 402, body: { error: "Payment required", status: "PAST_DUE" } });
    expect(stripe.requests).toEqual([]);
    expect(db.snapshot()).toEqual(before);
  });

  it("an admin whose trial is over sees the plans and can buy one; the rest stays closed (CAL-076)", async () => {
    db.seed("plan", { id: "plan_pro", tier: "PRO", name: "Pro", stripePriceId: "price_pro", priceCents: 29900, monthlyCallQuota: 2000, monthlyLeadQuota: 5000, active: true });
    const ended = (role = "ADMIN") => {
      const o = org({ role, subscriptionId: null });
      void prisma.subscription.updateMany({ where: { organizationId: o.id }, data: { status: "TRIALING" } });
      return o;
    };
    const o = ended();
    for (const [route, body] of [...CLOSED, ...PLAN]) {
      if (route === "POST /checkout" || route === "GET /plan") continue;
      expect([route, (await request(route, body, o)).status]).toEqual([route, 402]);
    }
    expect((await request("GET /plan", undefined, o)).status).toBe(200);
    expect((await request("GET /plan", undefined, ended("MEMBER"))).status).toBe(403);
    expect(db.row("organization", o.id)!.status).toBe("PAST_DUE");
    writesExpected = true;
    expect(await request("POST /checkout", { planTier: "PRO" }, o)).toMatchObject({ status: 200, body: { url: "https://checkout.stripe.test/s" } });
  });

  it.each(CLOSED)("control: %s works for an ACTIVE admin", async (route, body) => {
    writesExpected = true;
    db.seed("plan", { id: "plan_pro", tier: "PRO", stripePriceId: "price_pro" });
    const o = org({ status: "ACTIVE" });

    // The ledger's row lock is raw SQL.
    (db as unknown as { onRaw(fn: (sql: string, values: unknown[]) => unknown): void }).onRaw((_sql, [id]) =>
      db.rows("creditLedger").filter((l) => l.organizationId === id)
    );

    const res = await request(route, body, o);

    expect(res.status).toBe(200);
    if (!["GET /credits", "GET /spend-cap", "GET /usage"].includes(route)) expect(stripe.requests.length).toBeGreaterThan(0);
    if (route === "POST /credits/topup") {
      expect(db.rows("creditLedger")).toMatchObject([{ organizationId: o.id, balanceCents: 500 }]);
    }
  });
});

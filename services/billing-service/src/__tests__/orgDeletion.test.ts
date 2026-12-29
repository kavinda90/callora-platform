/**
 * CAL-070 — billing for an organisation that is being deleted: every webhook row
 * of decision 6, the internal cancel route, reportUsage and dunning.
 *
 * Real `createApp`, real Stripe library (it signs the webhooks and talks to a
 * fake Stripe over HTTP), real `isOrgClosed` on a fake database. Every
 * "nothing happens" case has a control where the same input does act.
 */
import { describe, it, expect, vi, beforeAll, beforeEach, afterAll } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { inspect } from "node:util";
import Stripe from "stripe";
import { prisma, isOrgClosed } from "@callora/shared";
import { createApp } from "../app.js";
import { reportUsage, setMeterItemCache, clearMeterItemCacheForOrg } from "../services/stripe.js";
import { dunningWorker } from "../workers/dunningWorker.js";
import { usageReporterWorker } from "../workers/usageReporterWorker.js";

const h = vi.hoisted(() => {
  process.env.NEXTAUTH_SECRET = "test-nextauth-secret-0123456789abcdef";
  process.env.NOTIFICATION_SERVICE_URL = "http://notification.test";
  return {
    stripePort: 0,
    stripeKey: "sk_test_dummy",
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    redis: new Map<string, string>(),
  };
});
const WEBHOOK_SECRET = "whsec_cal070_billing";

vi.mock("../../../../shared/src/prisma/index", async () => ({
  default: (await vi.importActual<any>("../../../../tests/_helpers/fake-org-db")).fakeOrgDb(),
}));
vi.mock("@callora/shared", async () => ({
  ...(await vi.importActual<object>("@callora/shared")),
  prisma: (await vi.importActual<any>("../../../../tests/_helpers/fake-org-db")).fakeOrgDb(),
  isOrgClosed: (await vi.importActual<any>("../../../../shared/src/quota/index")).isOrgClosed,
  getSecret: async (name: string) => {
    if (name === "STRIPE_WEBHOOK_SECRET") return "whsec_cal070_billing";
    return name === "STRIPE_SECRET_KEY" ? h.stripeKey : "";
  },
  logger: h.log,
  timeVendorCall: (_v: string, _o: string, fn: () => unknown) => fn(),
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
vi.mock("../lib/queue.js", () => ({
  redisConnection: {
    get: async (k: string) => h.redis.get(k) ?? null,
    set: async (key: string, value: string, ...flags: unknown[]) => {
      const old = h.redis.get(key) ?? null;
      if (!(flags.includes("XX") && old === null) && !(flags.includes("NX") && old !== null)) h.redis.set(key, value);
      return flags.includes("GET") ? old : "OK";
    },
    del: async (key: string) => void h.redis.delete(key),
    mget: async (...keys: string[]) => keys.map((key) => h.redis.get(key) ?? null),
    eval: async (_script: string, n: number, ...args: Array<string | number>) => {
      for (let i = 0; i < n; i++) {
        const key = String(args[i]);
        if (Number(args[n + i]) > Number(h.redis.get(key) ?? -1)) h.redis.set(key, String(args[n + i]));
      }
    },
  },
}));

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

/** Everything but the claims on events. */
const business = () => {
  const { stripeWebhookEvent: _claims, ...tables } = db.snapshot();
  return tables;
};
const businessWrites = () => db.writes.filter((w) => !w.startsWith("stripeWebhookEvent."));

// ---------------------------------------------------------------------------
// Fake Stripe
// ---------------------------------------------------------------------------
const STRIPE_SECRET_TEXT = "STRIPE-MESSAGE-MARKER owner@customer-a.test";

interface StripeSub {
  status: string;
  comment: string | null;
  customer?: string;
}
const stripeState = {
  subs: new Map<string, StripeSub>(),
  /** Card id -> customer. */
  cards: new Map<string, string>(),
  requests: [] as Array<{ method: string; path: string; params: URLSearchParams }>,
  fail: new Map<string, number | "drop">(), // "METHOD /path-prefix" -> status
};

const subJson = (id: string, s: StripeSub) => ({
  id,
  object: "subscription",
  status: s.status,
  created: 1_800_000_000,
  current_period_end: 1_900_000_000,
  cancellation_details: { comment: s.comment },
  items: { object: "list", data: [] },
});

const fakeStripe = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    const url = new URL(req.url ?? "/", "http://stripe");
    const params = new URLSearchParams(body || url.search);
    const method = req.method ?? "GET";
    stripeState.requests.push({ method, path: url.pathname, params });
    const send = (status: number, json: unknown) => {
      res.writeHead(status, { "content-type": "application/json", "request-id": "req_1" });
      res.end(JSON.stringify(json));
    };
    const error = (status: number, type: string, code?: string) =>
      send(status, { error: { type, code, message: STRIPE_SECRET_TEXT } });

    for (const [match, status] of stripeState.fail) {
      if (`${method} ${url.pathname}`.startsWith(match)) {
        if (status === "drop") return req.socket.destroy();
        return error(status, status === 401 ? "invalid_request_error" : "api_error");
      }
    }
    if (url.pathname === "/v1/subscriptions") {
      const open = [...stripeState.subs].filter(
        ([, s]) => s.customer === url.searchParams.get("customer") && s.status !== "canceled"
      );
      return send(200, { object: "list", has_more: false, data: open.map(([id, s]) => subJson(id, s)) });
    }
    if (url.pathname === "/v1/payment_methods") {
      const mine = [...stripeState.cards].filter(([, customer]) => customer === url.searchParams.get("customer"));
      return send(200, { object: "list", has_more: false, data: mine.map(([id]) => ({ id, object: "payment_method" })) });
    }
    const detached = /^\/v1\/payment_methods\/([^/]+)\/detach$/.exec(url.pathname);
    if (detached) {
      if (!stripeState.cards.delete(detached[1])) return error(404, "invalid_request_error", "resource_missing");
      return send(200, { id: detached[1], object: "payment_method", customer: null });
    }
    const subPath = /^\/v1\/subscriptions\/([^/]+)$/.exec(url.pathname);
    if (subPath) {
      const id = subPath[1];
      const sub = stripeState.subs.get(id);
      if (!sub) return error(404, "invalid_request_error", "resource_missing");
      if (method === "DELETE") {
        if (sub.status === "canceled") return error(404, "invalid_request_error", "resource_missing");
        sub.status = "canceled";
        sub.comment = params.get("cancellation_details[comment]");
      }
      return send(200, subJson(id, sub));
    }
    const invoicePath = /^\/v1\/invoices\/([^/]+)$/.exec(url.pathname);
    if (invoicePath) {
      return send(200, { id: invoicePath[1], object: "invoice", status: "open", subscription: `sub_${invoicePath[1].slice(3)}` });
    }
    if (/\/usage_records$/.test(url.pathname)) return send(200, { id: "mbur_1", object: "usage_record" });
    if (/^\/v1\/invoices\/[^/]+\/pay$/.test(url.pathname)) return send(200, { id: "in_1", object: "invoice", status: "open" });
    return error(404, "invalid_request_error", "resource_missing");
  });
});

const stripeCalls = () => stripeState.requests.map((r) => `${r.method} ${r.path}`);

// ---------------------------------------------------------------------------
// Sister services (calling, notification) are recorded, never reached.
// ---------------------------------------------------------------------------
const outbound: Array<{ url: string; headers: Record<string, string>; body: Row }> = [];
const realFetch = globalThis.fetch;
/** How many releases calling-service refuses before it accepts one. */
let refusedReleases = 0;
const releaseAnswers: number[] = [];
const releases = () => releaseAnswers;
vi.stubGlobal("fetch", async (input: any, init?: any) => {
  const url = String(input);
  if (!/\.test[/:]|notification-service/.test(url)) return realFetch(input, init);
  outbound.push({ url, headers: init?.headers ?? {}, body: JSON.parse(init?.body ?? "{}") });
  const status = url.endsWith("/internal/numbers/release") && refusedReleases-- > 0 ? 500 : 200;
  if (url.endsWith("/internal/numbers/release")) releaseAnswers.push(status);
  return new Response(JSON.stringify({ phoneNumber: "+15550000000" }), { status });
});

let server: http.Server;
let base = "";
const consoleSpies: ReturnType<typeof vi.spyOn>[] = [];

beforeAll(async () => {
  await new Promise<void>((r) => fakeStripe.listen(0, "127.0.0.1", () => r()));
  h.stripePort = (fakeStripe.address() as AddressInfo).port;
  server = createApp().listen(0, "127.0.0.1");
  await new Promise<void>((r) => server.once("listening", () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  for (const m of ["log", "warn", "error", "info"] as const) {
    consoleSpies.push(vi.spyOn(console, m).mockImplementation(() => undefined));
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

const MARKED = new Date("2026-12-25T00:00:00Z");

function seedOrg(id: string, marked: boolean) {
  db.seed("organization", { id, name: `Org ${id}`, status: "ACTIVE", gdprDeletedAt: marked ? MARKED : null, vapiPhoneNumberId: null });
  db.seed("subscription", {
    id: `dbsub-${id}`,
    organizationId: id,
    status: "ACTIVE",
    stripeCustomerId: `cus_${id}`,
    stripeSubscriptionId: `sub_${id}`,
  });
  db.seed("user", { id: `u-${id}`, organizationId: id, role: "ADMIN", email: `owner@customer-${id}.test`, name: "Owner" });
}

beforeEach(() => {
  db.reset();
  stripeState.subs.clear();
  stripeState.cards.clear();
  stripeState.requests.length = 0;
  stripeState.fail.clear();
  outbound.length = 0;
  refusedReleases = 0;
  releaseAnswers.length = 0;
  h.redis.clear();
  h.stripeKey = "sk_test_dummy";
  Object.values(h.log).forEach((f) => f.mockClear());
  consoleSpies.forEach((s) => s.mockClear());
  process.env.CALLING_SERVICE_URL = "http://calling.test";
  process.env.INTERNAL_SERVICE_TOKEN = "internal-test-token";
  process.env.STRIPE_METER_CALL_MINUTES = "price_calls";
  for (const org of ["a", "b"]) {
    clearMeterItemCacheForOrg(org);
    setMeterItemCache(org, "call_minutes", `si_${org}`);
  }
});

const signer = new Stripe("sk_test_dummy", { apiVersion: "2024-06-20" as any });
let eventNo = 0;

async function deliver(type: string, object: Row, id = `evt_${++eventNo}`) {
  const payload = JSON.stringify({ id, object: "event", type, data: { object } });
  const signature = signer.webhooks.generateTestHeaderString({ payload, secret: WEBHOOK_SECRET });
  const res = await realFetch(`${base}/api/billing/webhook`, {
    method: "POST",
    headers: { "content-type": "application/json", "stripe-signature": signature },
    body: payload,
  });
  await res.text();
  return res.status;
}

const checkout = (org: string, id?: string) =>
  deliver(
    "checkout.session.completed",
    {
      object: "checkout.session",
      customer: `cus_new_${org}`,
      subscription: `sub_late_${org}`,
      metadata: { organizationId: org },
    },
    id
  );

const subscriptionEvent = (
  type: "created" | "updated" | "deleted",
  org: string,
  id = `sub_late_${org}`,
  eventId?: string
) =>
  deliver(
    `customer.subscription.${type}`,
    {
      id,
      object: "subscription",
      status: type === "deleted" ? "canceled" : "active",
      current_period_end: 1_900_000_000,
      metadata: { organizationId: org },
    },
    eventId
  );

const paymentFailed = (org: string) =>
  deliver("invoice.payment_failed", { id: `in_${org}`, object: "invoice", customer: `cus_${org}` });

const lateAudits = () => db.rows("auditLog").filter((r) => r.action === "GDPR_LATE_SUBSCRIPTION_CANCELLED");
const everythingLogged = () =>
  [...consoleSpies.flatMap((s) => s.mock.calls), ...Object.values(h.log).flatMap((f) => f.mock.calls)].flat();

function expectCleanLogs() {
  const text = everythingLogged().map((v) => inspect(v, { depth: 8 })).join("\n");
  expect(text).not.toContain("STRIPE-MESSAGE-MARKER");
  expect(text).not.toMatch(/[\w.+-]+@[\w-]+\.\w+/);
  const hasError = (v: unknown, depth = 0): boolean =>
    v instanceof Error || (depth < 3 && typeof v === "object" && v !== null && Object.values(v).some((x) => hasError(x, depth + 1)));
  expect(everythingLogged().some((v) => hasError(v))).toBe(false);
}

const settle = () => new Promise((r) => setTimeout(r, 30));

// ---------------------------------------------------------------------------
// Decision 6: Stripe webhooks
// ---------------------------------------------------------------------------
describe.each([
  ["checkout.session.completed", (org: string, eventId?: string) => checkout(org, eventId)],
  ["customer.subscription.created", (org: string, eventId?: string) => subscriptionEvent("created", org, undefined, eventId)],
  ["customer.subscription.updated", (org: string, eventId?: string) => subscriptionEvent("updated", org, undefined, eventId)],
])("%s", (name, send) => {
  beforeEach(() => {
    stripeState.subs.set("sub_late_a", { status: "active", comment: null });
    stripeState.subs.set("sub_b", { status: "active", comment: null });
  });

  it("marked: cancels that subscription only, records it once, changes no status and buys no number", async () => {
    seedOrg("a", true);
    seedOrg("b", false);
    const before = business();

    expect(await send("a")).toBe(200);
    await settle();

    // A payment page may have saved a card as well.
    const cards = name === "checkout.session.completed" ? ["GET /v1/payment_methods"] : [];
    expect(stripeCalls()).toEqual(["DELETE /v1/subscriptions/sub_late_a", ...cards]);
    expect(stripeState.subs.get("sub_late_a")!.status).toBe("canceled");
    expect(stripeState.subs.get("sub_b")!.status).toBe("active");
    expect(outbound).toEqual([]);
    expect(lateAudits()).toEqual([expect.objectContaining({ organizationId: "a", target: "sub_late_a", actorType: "SYSTEM" })]);
    const after = business();
    expect(after.organization).toEqual(before.organization);
    expect(after.subscription).toEqual(before.subscription);
    expect(businessWrites()).toEqual(["auditLog.create"]);
    expectCleanLogs();
  });

  it("control, unmarked: the same event activates the organisation and provisions a number", async () => {
    seedOrg("a", false);

    expect(await send("a")).toBe(200);
    await settle();

    expect(db.row("subscription", "dbsub-a")).toMatchObject({ status: "ACTIVE", stripeSubscriptionId: "sub_late_a" });
    expect(db.writes).toContain("organization.updateMany");
    expect(outbound.map((o) => o.url)).toContain("http://calling.test/internal/numbers/provision");
    expect(stripeCalls().filter((c) => c.startsWith("DELETE"))).toEqual([]);
    expect(lateAudits()).toEqual([]);
  });

  it("a failed late cancel answers 500 and works when Stripe delivers again", async () => {
    seedOrg("a", true);
    stripeState.fail.set("DELETE /v1/subscriptions", 500);

    expect(await send("a", "evt_same")).toBe(500);
    expect(stripeState.subs.get("sub_late_a")!.status).toBe("active");
    expect(lateAudits()).toEqual([]);
    expectCleanLogs();

    stripeState.fail.clear();
    expect(await send("a", "evt_same")).toBe(200);
    expect(stripeState.subs.get("sub_late_a")!.status).toBe("canceled");
    expect(lateAudits()).toHaveLength(1);
  });

  it("a failed audit write answers 500 and is recorded on redelivery, once", async () => {
    seedOrg("a", true);
    db.failOnce("auditLog", "create");

    expect(await send("a", "evt_same")).toBe(500);
    expect(stripeState.subs.get("sub_late_a")!.status).toBe("canceled");
    expect(lateAudits()).toEqual([]);

    expect(await send("a", "evt_same")).toBe(200);
    expect(lateAudits()).toHaveLength(1);
    expect(await send("a")).toBe(200);
    expect(lateAudits()).toHaveLength(1);
  });

  it("a subscription that someone else cancelled gets no late-cancellation record", async () => {
    seedOrg("a", true);
    stripeState.subs.set("sub_late_a", { status: "canceled", comment: "by the customer" });

    expect(await send("a")).toBe(200);
    expect(lateAudits()).toEqual([]);
  });

  it("an unknown organisation's subscription is never cancelled", async () => {
    stripeState.subs.set("sub_late_ghost", { status: "active", comment: null });
    seedOrg("b", false);
    const before = business();

    expect(await send("ghost", "evt_same")).toBe(500);
    // Never remembered as done: Stripe's redelivery of it fails in the same way.
    expect(await send("ghost", "evt_same")).toBe(500);

    expect(stripeState.requests).toEqual([]);
    expect(stripeState.subs.get("sub_late_ghost")!.status).toBe("active");
    expect(business()).toEqual(before);
  });

  it("a failed organisation lookup answers 500 and changes nothing", async () => {
    seedOrg("a", false);
    db.failOnce("organization", "findUnique");
    const before = business();

    expect(await send("a", "evt_same")).toBe(500);

    expect(business()).toEqual(before);
    expect(stripeState.requests).toEqual([]);
    expect(outbound).toEqual([]);

    expect(await send("a", "evt_same")).toBe(200);
    await settle();
    expect(db.row("subscription", "dbsub-a")).toMatchObject({ stripeSubscriptionId: "sub_late_a" });
  });
});

describe("customer.subscription.deleted", () => {
  it("marked, calling-service not configured: 500, so Stripe delivers it again", async () => {
    seedOrg("a", true);
    delete process.env.CALLING_SERVICE_URL;
    expect(await subscriptionEvent("deleted", "a", "sub_a")).toBe(500);
  });

  it("marked: cancels the subscription row, leaves the organisation and releases its number", async () => {
    seedOrg("a", true);
    const before = db.snapshot().organization;

    expect(await subscriptionEvent("deleted", "a", "sub_a")).toBe(200);
    await vi.waitFor(() => expect(outbound).toHaveLength(1));
    await settle();

    expect(db.row("subscription", "dbsub-a")!.status).toBe("CANCELED");
    expect(db.snapshot().organization).toEqual(before);
    expect(outbound).toEqual([
      {
        url: "http://calling.test/internal/numbers/release",
        headers: expect.objectContaining({ "x-internal-token": "internal-test-token" }),
        body: { orgId: "a" },
      },
    ]);
  });

  it.each<[string, () => void, number]>([
    ["the subscription row can't be written", () => db.failOnce("subscription", "update"), 0],
    ["the organisation lookup fails", () => db.failOnce("organization", "findUnique"), 0],
    ["calling-service refuses the release", () => void (refusedReleases = 1), 1],
  ])("marked, when %s: 500, then the same event releases the number", async (_name, arrange, refusals) => {
    seedOrg("a", true);
    arrange();

    expect(await subscriptionEvent("deleted", "a", "sub_a", "evt_same")).toBe(500);
    expect(await subscriptionEvent("deleted", "a", "sub_a", "evt_same")).toBe(200);
    expect(await subscriptionEvent("deleted", "a", "sub_a", "evt_same")).toBe(200);

    expect(db.row("subscription", "dbsub-a")!.status).toBe("CANCELED");
    // Released by the second delivery; the third one did nothing.
    expect(releases()).toEqual(refusals ? [500, 200] : [200]);
  });

  it("control, unmarked: the organisation is cancelled and the number stays for now", async () => {
    seedOrg("a", false);
    stripeState.subs.set("sub_a", { status: "canceled", comment: null });

    expect(await subscriptionEvent("deleted", "a", "sub_a")).toBe(200);
    await settle();

    expect(db.row("organization", "a")!.status).toBe("CANCELED");
    expect(db.row("subscription", "dbsub-a")!.status).toBe("CANCELED");
    expect(outbound).toEqual([]);
  });
});

describe("invoice.payment_failed", () => {
  it("marked: changes nothing and sends nothing", async () => {
    seedOrg("a", true);
    const before = business();

    expect(await paymentFailed("a")).toBe(200);
    await settle();

    expect(business()).toEqual(before);
    expect(outbound).toEqual([]);
    expectCleanLogs();
  });

  it("control, unmarked: PAST_DUE and an email", async () => {
    seedOrg("a", false);

    expect(await paymentFailed("a")).toBe(200);

    expect(db.row("organization", "a")!.status).toBe("PAST_DUE");
    expect(db.row("subscription", "dbsub-a")!.status).toBe("PAST_DUE");
    expect(outbound.map((o) => o.url)).toEqual(["http://notification.test/internal/send-email"]);
  });
});

// ---------------------------------------------------------------------------
// POST /internal/deletion/cancel-subscription
// ---------------------------------------------------------------------------
async function cancel(orgId?: unknown) {
  const res = await realFetch(`${base}/internal/deletion/cancel-subscription`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(orgId === undefined ? {} : { orgId }),
  });
  return { status: res.status, body: (await res.json()) as Row };
}

describe("POST /internal/deletion/cancel-subscription", () => {
  beforeEach(() => {
    stripeState.subs.set("sub_a", { status: "active", comment: null, customer: "cus_a" });
    stripeState.subs.set("sub_b", { status: "active", comment: null, customer: "cus_b" });
  });

  it("cancels every open subscription of the customer, not only the stored one", async () => {
    seedOrg("a", true);
    stripeState.subs.set("sub_first", { status: "past_due", comment: null, customer: "cus_a" });
    expect((await cancel("a")).status).toBe(200);
    expect([...stripeState.subs].map(([id, s]) => [id, s.status])).toEqual([
      ["sub_a", "canceled"],
      ["sub_b", "active"],
      ["sub_first", "canceled"],
    ]);
  });

  it("502 when the customer's subscriptions can't be listed", async () => {
    seedOrg("a", true);
    stripeState.fail.set("GET /v1/subscriptions", 500);
    expect((await cancel("a")).status).toBe(502);
    expectCleanLogs();
  });

  it("removes every saved card, also of the customer from the sign-up, and no one else's (CAL-121)", async () => {
    seedOrg("a", true);
    db.seed("tenantProvisioning", { id: "t", organizationId: "a", stripeCustomerId: "cus_a_signup" });
    for (const [id, customer] of [["pm_1", "cus_a"], ["pm_2", "cus_a"], ["pm_3", "cus_a_signup"], ["pm_b", "cus_b"]]) {
      stripeState.cards.set(id, customer);
    }
    expect((await cancel("a")).status).toBe(200);
    expect([...stripeState.cards.keys()]).toEqual(["pm_b"]);
    // The subscription first: nothing may charge a card that is being removed.
    const calls = stripeCalls();
    expect(calls.indexOf("DELETE /v1/subscriptions/sub_a")).toBeLessThan(calls.indexOf("POST /v1/payment_methods/pm_1/detach"));
  });

  it.each([["GET /v1/payment_methods"], ["POST /v1/payment_methods"]])("502 when %s fails, and a retry removes the card", async (request) => {
    seedOrg("a", true);
    stripeState.cards.set("pm_1", "cus_a");
    stripeState.fail.set(request, 500);
    expect((await cancel("a")).status).toBe(502);
    expectCleanLogs();
    stripeState.fail.clear();
    expect((await cancel("a")).status).toBe(200);
    expect(stripeState.cards.size).toBe(0);
  });

  it("409 for an unmarked organisation, with no Stripe request", async () => {
    seedOrg("a", false);
    expect((await cancel("a")).status).toBe(409);
    expect(stripeState.requests).toEqual([]);
    expect(stripeState.subs.get("sub_a")!.status).toBe("active");
  });

  it("409 for an unknown organisation, with no Stripe request", async () => {
    // A stray subscription row must not be enough: the organisation decides.
    db.seed("subscription", { id: "x", organizationId: "ghost", stripeSubscriptionId: "sub_a" });
    expect((await cancel("ghost")).status).toBe(409);
    expect(stripeState.requests).toEqual([]);
  });

  it("400 without an organisation id", async () => {
    expect((await cancel()).status).toBe(400);
    expect(stripeState.requests).toEqual([]);
  });

  it("control, marked: 200 and only that organisation's subscription is cancelled", async () => {
    seedOrg("a", true);
    seedOrg("b", true);
    const res = await cancel("a");
    expect(res).toEqual({ status: 200, body: { cancelled: true } });
    expect(stripeCalls()).toEqual(["GET /v1/subscriptions", "DELETE /v1/subscriptions/sub_a", "GET /v1/payment_methods"]);
    expect(stripeState.subs.get("sub_b")!.status).toBe("active");
    expect(db.writes).toEqual([]);
  });

  it.each([
    ["no subscription row", () => db.seed("organization", { id: "n", gdprDeletedAt: MARKED })],
    [
      "no Stripe subscription",
      () => {
        db.seed("organization", { id: "n", gdprDeletedAt: MARKED });
        db.seed("subscription", { id: "s", organizationId: "n", stripeSubscriptionId: null });
      },
    ],
  ])("200 with %s, and no Stripe request", async (_name, seed) => {
    seed();
    expect((await cancel("n")).status).toBe(200);
    expect(stripeState.requests).toEqual([]);
  });

  it.each([
    ["already cancelled", () => void (stripeState.subs.get("sub_a")!.status = "canceled")],
    ["missing in Stripe", () => void stripeState.subs.delete("sub_a")],
  ])("200 when the subscription is %s, also when asked twice", async (_name, arrange) => {
    seedOrg("a", true);
    arrange();
    expect((await cancel("a")).status).toBe(200);
    expect((await cancel("a")).status).toBe(200);
    expectCleanLogs();
  });

  it.each<[string, () => void]>([
    ["Stripe fails and the subscription is still active", () => void stripeState.fail.set("DELETE", 500)],
    [
      "Stripe fails and the lookup fails too",
      () => {
        stripeState.fail.set("DELETE", 500);
        stripeState.fail.set("GET", 500);
      },
    ],
    [
      "Stripe rejects the key",
      () => {
        stripeState.fail.set("DELETE", 401);
        stripeState.fail.set("GET", 401);
      },
    ],
    [
      "Stripe drops the connection",
      () => {
        stripeState.fail.set("DELETE", "drop");
        stripeState.fail.set("GET", "drop");
      },
    ],
    ["there is no Stripe key", () => void (h.stripeKey = "")],
    ["the organisation lookup fails", () => db.failOnce("organization", "findUnique")],
    ["the subscription lookup fails", () => db.failOnce("subscription", "findUnique")],
  ])("502 when %s", async (_name, arrange) => {
    seedOrg("a", true);
    arrange();
    const res = await cancel("a");
    expect(res).toEqual({ status: 502, body: { error: "cancel_failed" } });
    expect(stripeState.subs.get("sub_a")!.status).toBe("active");
    // A lookup error is ours; Stripe text, addresses and error objects must not be logged.
    expectCleanLogs();
  });
});

// ---------------------------------------------------------------------------
// Metered usage
// ---------------------------------------------------------------------------
const usageCalls = () => stripeCalls().filter((c) => c.includes("usage_records"));

describe("reportUsage", () => {
  it.each(["call_minutes", "number_rental"] as const)("reports no %s for a marked organisation", async (meter) => {
    seedOrg("a", true);
    setMeterItemCache("a", meter, "si_a");

    await expect(reportUsage("a", meter, 3, "2026-12-25T10")).resolves.toEqual({ ok: false, reason: "organization closed" });
    expect(stripeState.requests).toEqual([]);
  });

  it.each(["call_minutes", "number_rental"] as const)("control: reports %s for an unmarked one", async (meter) => {
    seedOrg("a", false);
    setMeterItemCache("a", meter, "si_a");

    await expect(reportUsage("a", meter, 3, "2026-12-25T10")).resolves.toMatchObject({ ok: true });
    expect(usageCalls()).toEqual(["POST /v1/subscription_items/si_a/usage_records"]);
  });

  it("POST /internal/usage/report accepts nothing for a marked organisation", async () => {
    seedOrg("a", true);
    seedOrg("b", false);
    const report = async (orgId: string) => {
      const res = await realFetch(`${base}/internal/usage/report`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ orgId, meter: "call_minutes", quantity: 2, hourBucket: "2026-12-25T10" }),
      });
      return (await res.json()) as Row;
    };

    expect(await report("a")).toMatchObject({ reason: "organization closed" });
    expect(usageCalls()).toEqual([]);
    expect(await report("b")).toMatchObject({ ok: true });
    expect(usageCalls()).toEqual(["POST /v1/subscription_items/si_b/usage_records"]);
  });

  it.each([
    [true, ["POST /v1/subscription_items/si_b/usage_records"]],
    [false, ["POST /v1/subscription_items/si_a/usage_records", "POST /v1/subscription_items/si_b/usage_records"]],
  ])("hourly reporter, mark landing after the batch was loaded = %s", async (mark, expected) => {
    for (const org of ["a", "b"]) {
      seedOrg(org, false);
      db.seed("usageRecord", { id: `r-${org}`, organizationId: org, periodStart: new Date(), callsMade: 1, vapiSpendCents: 50, leadsScraped: 0 });
    }
    if (mark) {
      db.after("usageRecord", "findMany", () => void prisma.organization.update({ where: { id: "a" }, data: { gdprDeletedAt: MARKED } }));
    }

    h.redis.set("billing:usage:lastRound", String(Date.now())); // not the first round, which sends nothing
    await usageReporterWorker({} as never);

    expect(usageCalls().sort()).toEqual(expected);
  });
});

// ---------------------------------------------------------------------------
// Dunning
// ---------------------------------------------------------------------------
const dueRow = (org: string, attempt: number, status: string) => ({
  id: `dun-${org}`,
  organizationId: org,
  invoiceId: `in_${org}`,
  subscriptionId: `sub_${org}`,
  attempt,
  status,
  nextActionAt: new Date(Date.now() - 1000),
});

describe.each([
  ["card retry", 1, "ACTIVE", "POST /v1/invoices/in_a/pay"],
  ["final cancellation", 4, "SUSPENDED", "DELETE /v1/subscriptions/sub_a"],
])("dunning, %s", (_name, attempt, status, stripeCall) => {
  beforeEach(() => {
    stripeState.subs.set("sub_a", { status: "active", comment: null });
  });

  it.each([
    ["already marked", "before"],
    ["marked after the batch was loaded", "after"],
  ])("only closes the row when %s", async (_n, when) => {
    seedOrg("a", when === "before");
    db.seed("dunningState", dueRow("a", attempt, status));
    if (when === "after") {
      db.after("dunningState", "findMany", () => void prisma.organization.update({ where: { id: "a" }, data: { gdprDeletedAt: MARKED } }));
    }
    const dunning = db.snapshot().dunningState;

    await dunningWorker({} as never);

    expect(await isOrgClosed("a")).toBe(true);
    expect(stripeState.requests).toEqual([]);
    expect(outbound).toEqual([]);
    // Closed, so that it doesn't fill later batches.
    expect(db.snapshot().dunningState).toEqual(dunning.map((d) => ({ ...d, status: "CANCELED" })));
    expect(db.row("organization", "a")!.status).toBe("ACTIVE");
    expect(db.rows("auditLog")).toEqual([]);
    expectCleanLogs();
  });

  it("control, unmarked: calls Stripe, emails and advances the row", async () => {
    seedOrg("a", false);
    db.seed("dunningState", dueRow("a", attempt, status));

    await dunningWorker({} as never);

    expect(stripeCalls()).toContain(stripeCall);
    expect(outbound).toHaveLength(1);
    expect(db.row("dunningState", "dun-a")!.attempt).toBe(attempt + 1);
    expect(db.rows("auditLog")).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// Logs
// ---------------------------------------------------------------------------
describe("logs of the deleted organisation's number release", () => {
  it("answers 500 without an error object in the logs, and works when Stripe delivers again", async () => {
    seedOrg("a", true);
    const stubbed = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: any, init?: any) => {
      if (String(input).startsWith("http://calling.test")) throw new TypeError("fetch failed");
      return realFetch(input, init);
    });
    try {
      expect(await subscriptionEvent("deleted", "a", "sub_a", "evt_same")).toBe(500);
    } finally {
      vi.stubGlobal("fetch", stubbed);
    }
    expectCleanLogs();
    expect(await subscriptionEvent("deleted", "a", "sub_a", "evt_same")).toBe(200);
    expect(outbound.map((o) => o.url)).toEqual(["http://calling.test/internal/numbers/release"]);
  });
});

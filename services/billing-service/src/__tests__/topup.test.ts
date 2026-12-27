/**
 * CAL-091 — a top-up is charged once and credited once.
 *
 * Real `createApp`, real session check, real Stripe library talking to a fake
 * Stripe with state on loopback, and the shared fake database. It has no
 * isolation between transactions: locking is checked on PostgreSQL in
 * tests/integration/topups.check.mjs.
 */
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach, afterAll } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { randomUUID } from "node:crypto";
import { inspect } from "node:util";
import jwt from "jsonwebtoken";
import Stripe from "stripe";
import { prisma } from "@callora/shared";
import { createApp } from "../app.js";
import { buildTopupReport } from "../scripts/topupReport.js";

const SECRET = "test-nextauth-secret-0123456789abcdef";
const WEBHOOK_SECRET = "whsec_cal091";

const h = vi.hoisted(() => {
  process.env.NEXTAUTH_SECRET = "test-nextauth-secret-0123456789abcdef";
  return { stripePort: 0, logs: [] as unknown[] };
});

vi.mock("@callora/shared", async () => {
  const actual = await vi.importActual<any>("@callora/shared");
  const log = (...a: unknown[]) => void h.logs.push(a);
  return {
    ...actual,
    prisma: (await vi.importActual<any>("../../../../tests/_helpers/fake-org-db")).fakeOrgDb(),
    getSecret: async (name: string) =>
      name === "STRIPE_WEBHOOK_SECRET" ? "whsec_cal091" : name === "STRIPE_SECRET_KEY" ? "sk_test_dummy" : "",
    logger: { info: log, warn: log, error: log, debug: log },
    timeVendorCall: (_v: string, _o: string, fn: () => unknown) => fn(),
  };
});
vi.mock("../../../../shared/src/prisma/index", async () => ({
  default: (await vi.importActual<any>("../../../../tests/_helpers/fake-org-db")).fakeOrgDb(),
}));
vi.mock("stripe", async () => {
  const actual = await vi.importActual<any>("stripe");
  const Real = actual.default ?? actual;
  return {
    default: class extends Real {
      constructor(key: string, config: object) {
        super(key, { ...config, host: "127.0.0.1", port: h.stripePort, protocol: "http" });
      }
    },
  };
});
vi.mock("../lib/queue.js", () => ({ redisConnection: { get: async () => null, set: async () => undefined } }));

type Row = Record<string, any>;
const db = prisma as unknown as {
  reset(): void;
  seed(model: string, ...rows: Row[]): void;
  rows(model: string): Row[];
  snapshot(): Record<string, Row[]>;
  writes: string[];
  failOnce(model: string, op: string): void;
  onRaw(fn: (sql: string, values: unknown[]) => unknown): void;
};

// ── Fake Stripe ─────────────────────────────────────────────────────────────

/** Text that must never reach an answer or a log. */
const PRIVATE = ["abcd****wxyz", "Jane Holder", "jane@example.com", "pi_1_secret_9"];
const LEAK = {
  message: `Invalid API Key provided: ${PRIVATE[0]} for ${PRIVATE[1]} ${PRIVATE[2]}`,
  payment_intent: { client_secret: PRIVATE[3], billing: { name: PRIVATE[1], email: PRIVATE[2] } },
};

type Post =
  | "ok" | "card" | "invalid" | "404" | "401" | "429" | "in-use" | "idempotency"
  | "500-nothing" | "500-after" | "drop-after" | "processing" | "requires_action" | "requires_payment_method";
type List = "ok" | "500" | "drop" | "401" | "429" | "garbage" | "missing" | "page2-500";

const stripe = {
  intents: [] as Row[],
  requests: [] as { method: string; path: string; params: URLSearchParams; key?: string }[],
  /** As Stripe: the same key brings back the first answer. */
  keyed: new Map<string, [number, unknown]>(),
  running: new Set<string>(),
  post: "ok" as Post,
  list: "ok" as List,
  cancelFails: false,
  holds: [] as ((release: () => void) => void)[],
};
/** Holds the answer to the next new payment, after Stripe has made it. */
const holdCreate = () => new Promise<() => void>((arrive) => stripe.holds.push(arrive));

const errorOf = (status: number, type: string, more: object = {}): [number, unknown] => [
  status,
  { error: { type, ...LEAK, ...more } },
];

function createIntent(params: URLSearchParams): [number, unknown] {
  const post = stripe.post;
  if (post === "invalid") return errorOf(400, "invalid_request_error");
  if (post === "404") return errorOf(404, "invalid_request_error", { code: "resource_missing" });
  if (post === "500-nothing") return errorOf(500, "api_error");
  const amount = Number(params.get("amount"));
  const status =
    post === "card" || post === "requires_payment_method"
      ? "requires_payment_method"
      : post === "processing" || post === "requires_action"
        ? post
        : "succeeded";
  const intent: Row = {
    id: `pi_${stripe.intents.length + 1}`,
    object: "payment_intent",
    status,
    currency: params.get("currency"),
    customer: params.get("customer"),
    amount,
    amount_received: status === "succeeded" ? amount : 0,
    created: Math.floor(Date.now() / 1000),
    metadata: Object.fromEntries(
      [...params].filter(([k]) => k.startsWith("metadata[")).map(([k, v]) => [k.slice(9, -1), v])
    ),
  };
  stripe.intents.push(intent);
  if (post === "card") {
    return errorOf(402, "card_error", { code: "card_declined", message: "Your card was declined." });
  }
  if (post === "500-after") return errorOf(500, "api_error");
  return [200, { ...intent }];
}

function listIntents(query: URLSearchParams): [number, unknown] {
  const customer = query.get("customer");
  const since = Number(query.get("created[gte]") ?? 0);
  const all = stripe.intents
    .filter((i) => (!customer || i.customer === customer) && i.created >= since)
    .reverse();
  const from = query.get("starting_after") ? all.findIndex((i) => i.id === query.get("starting_after")) + 1 : 0;
  const data = all.slice(from, from + Number(query.get("limit") ?? 10));
  return [200, { object: "list", data, has_more: from + data.length < all.length, url: "/v1/payment_intents" }];
}

const server = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    const url = new URL(req.url ?? "/", "http://stripe");
    const method = req.method ?? "GET";
    const params = method === "GET" ? url.searchParams : new URLSearchParams(body);
    const key = req.headers["idempotency-key"] as string | undefined;
    stripe.requests.push({ method, path: url.pathname, params, key });
    const send = ([status, json]: [number, unknown]) => {
      if (res.destroyed) return;
      res.writeHead(status, { "content-type": "application/json", "request-id": "req_1", "stripe-should-retry": "false" });
      res.end(typeof json === "string" ? json : JSON.stringify(json));
    };

    if (method === "GET" && url.pathname === "/v1/payment_intents") {
      const list = stripe.list;
      if (list === "drop") return void req.socket.destroy();
      if (list === "500") return send(errorOf(500, "api_error"));
      if (list === "401") return send(errorOf(401, "invalid_request_error"));
      if (list === "429") return send(errorOf(429, "invalid_request_error"));
      if (list === "garbage") return send([200, "<html>bad gateway</html>"]);
      if (list === "missing") return send(errorOf(404, "invalid_request_error", { code: "resource_missing" }));
      if (list === "page2-500" && params.get("starting_after")) return send(errorOf(500, "api_error"));
      return send(listIntents(params));
    }
    const one = method === "GET" && /^\/v1\/payment_intents\/([^/]+)$/.exec(url.pathname);
    if (one) return send([200, { metadata: {}, ...stripe.intents.find((i) => i.id === one[1]), id: one[1] }]);
    const cancel = /^\/v1\/payment_intents\/([^/]+)\/cancel$/.exec(url.pathname);
    if (cancel) {
      if (stripe.cancelFails) return send(errorOf(500, "api_error"));
      const intent = stripe.intents.find((i) => i.id === cancel[1])!;
      intent.status = "canceled";
      return send([200, { ...intent }]);
    }
    if (method === "POST" && url.pathname === "/v1/payment_intents") {
      if (stripe.post === "401") return send(errorOf(401, "invalid_request_error"));
      if (stripe.post === "429") return send(errorOf(429, "invalid_request_error"));
      if (stripe.post === "idempotency") return send(errorOf(400, "idempotency_error"));
      if (stripe.post === "in-use" || stripe.running.has(key!)) {
        return send(errorOf(409, "invalid_request_error", { code: "idempotency_key_in_use" }));
      }
      let answer = stripe.keyed.get(key!);
      const fresh = !answer;
      if (!answer) {
        answer = createIntent(params);
        // Stripe keeps no result for a request that failed validation.
        if (answer[0] !== 400 && answer[0] !== 404) stripe.keyed.set(key!, answer);
      }
      if (stripe.post === "drop-after") return void req.socket.destroy();
      const hold = fresh ? stripe.holds.shift() : undefined;
      if (!hold) return send(answer);
      stripe.running.add(key!);
      return hold(() => {
        stripe.running.delete(key!);
        send(answer);
      });
    }
    send(errorOf(404, "invalid_request_error"));
  });
});

const creates = () => stripe.requests.filter((r) => r.method === "POST" && r.path === "/v1/payment_intents");

// ── Harness ─────────────────────────────────────────────────────────────────

let base = "";
let app: http.Server;
const listen = (s: http.Server) =>
  new Promise<number>((ok) => s.once("listening", () => ok((s.address() as AddressInfo).port)).listen(0, "127.0.0.1"));
beforeAll(async () => {
  h.stripePort = await listen(server);
  app = http.createServer(createApp());
  base = `http://127.0.0.1:${await listen(app)}`;
});
afterAll(() => {
  for (const s of [app, server]) {
    s.closeAllConnections();
    s.close();
  }
});

let orgNo = 0;
beforeEach(() => {
  db.reset();
  db.onRaw((sql, [organizationId]) => {
    if (!/FOR UPDATE/.test(sql)) return [];
    return db.rows("creditLedger").filter((l) => l.organizationId === organizationId);
  });
  Object.assign(stripe, { intents: [], requests: [], post: "ok", list: "ok", cancelFails: false, holds: [] });
  stripe.keyed.clear();
  stripe.running.clear();
  h.logs.length = 0;
  for (const m of ["log", "warn", "error"] as const) {
    vi.spyOn(console, m).mockImplementation((...a) => void h.logs.push(a));
  }
});
afterEach(() => {
  // Whatever happened in the test, nothing private was logged.
  const logged = inspect(h.logs, { depth: 10 });
  for (const text of PRIVATE) expect(logged).not.toContain(text);
  vi.restoreAllMocks();
});

interface Org {
  id: string;
  token: string;
  customer: string;
}
function org({ status = "ACTIVE", role = "ADMIN", marked = false, card = true } = {}): Org {
  const id = `org-${++orgNo}`;
  const userId = `u-${id}`;
  db.seed("organization", { id, name: id, status, gdprDeletedAt: marked ? new Date() : null });
  db.seed("user", { id: userId, organizationId: id, role, tokenVersion: 0, emailVerified: true });
  if (card) {
    db.seed("tenantProvisioning", { id: `tp-${id}`, organizationId: id, stripeCustomerId: `cus_${id}`, defaultPaymentMethodId: `pm_${id}` });
  }
  const token = jwt.sign({ userId, organizationId: id, email: `a@${id}.test`, role, tokenVersion: 0 }, SECRET, { expiresIn: 600 });
  return { id, token, customer: `cus_${id}` };
}

async function topup(o: Org, body: Row = {}) {
  const res = await fetch(`${base}/api/billing/credits/topup`, {
    method: "POST",
    headers: { authorization: `Bearer ${o.token}`, "content-type": "application/json" },
    body: JSON.stringify({ amountCents: 2500, key: randomUUID(), ...body }),
  });
  const json = (await res.json()) as Row;
  for (const text of PRIVATE) expect(JSON.stringify(json)).not.toContain(text);
  return { status: res.status, body: json };
}

const signer = new Stripe("sk_test_dummy", { apiVersion: "2024-06-20" as never });
let eventNo = 0;
async function deliver(type: string, object: Row, id = `evt_${++eventNo}`) {
  const payload = JSON.stringify({ id, object: "event", type, data: { object } });
  const res = await fetch(`${base}/api/billing/webhook`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "stripe-signature": signer.webhooks.generateTestHeaderString({ payload, secret: WEBHOOK_SECRET }),
    },
    body: payload,
  });
  await res.arrayBuffer();
  return res.status;
}

const balance = (o: Org) => db.rows("creditLedger").find((l) => l.organizationId === o.id)?.balanceCents ?? 0;
const attempts = (o: Org) => db.rows("creditTransaction").filter((r) => r.organizationId === o.id);
const kinds = (o: Org) => attempts(o).map((r) => r.kind);
const audits = (o: Org, action = "credits.topup") =>
  db.rows("auditLog").filter((a) => a.organizationId === o.id && a.action === action);
const age = (o: Org, ms: number) => {
  // The fake hands out copies, so the row is changed through the client.
  return (prisma as any).creditTransaction.updateMany({
    where: { organizationId: o.id },
    data: { createdAt: new Date(Date.now() - ms) },
  });
};
const HOUR = 3_600_000;
const MINUTE = 60_000;

/** A payment as an event carries it. */
const payment = (o: Org, key: string, more: Row = {}) => ({
  id: "pi_event",
  object: "payment_intent",
  status: "succeeded",
  currency: "usd",
  amount_received: 2500,
  metadata: { organizationId: o.id, kind: "credits-topup", topupId: `topup:${o.id}:${key}` },
  ...more,
});

/** An attempt that is saved and unconfirmed, with nothing made at Stripe. */
async function unfinished(o: Org) {
  const key = randomUUID();
  stripe.post = "500-nothing";
  expect((await topup(o, { key })).status).toBe(202);
  stripe.post = "ok";
  stripe.keyed.clear();
  stripe.requests = [];
  return key;
}

// ── Charging ────────────────────────────────────────────────────────────────

describe("one key, one charge", () => {
  it("charges with our own idempotency key and credits once, with its audit row", async () => {
    const o = org();
    const key = randomUUID();

    const res = await topup(o, { key });

    expect(res).toEqual({ status: 200, body: { status: "succeeded", paymentIntentId: "pi_1" } });
    const [create] = creates();
    expect(create.key).toBe(`topup:${o.id}:${key}`);
    expect(Object.fromEntries(create.params)).toEqual({
      amount: "2500",
      currency: "usd",
      customer: o.customer,
      payment_method: `pm_${o.id}`,
      off_session: "true",
      confirm: "true",
      "metadata[organizationId]": o.id,
      "metadata[kind]": "credits-topup",
      "metadata[topupId]": `topup:${o.id}:${key}`,
    });
    expect(balance(o)).toBe(2500);
    expect(attempts(o)).toMatchObject([{ kind: "TOPUP", amountCents: 2500, balanceAfterCents: 2500, ref: "pi_1" }]);
    expect(audits(o)).toHaveLength(1);
    expect(audits(o)[0].metadata).toEqual({ amountCents: 2500, paymentIntentId: "pi_1" });
  });

  it.each([
    ["no key", { key: undefined }, "topup_key_required"],
    ["a key that is no UUID", { key: "abc" }, "topup_key_required"],
    ["an amount under $1", { amountCents: 99 }, undefined],
    ["an amount over $1000", { amountCents: 100_001 }, undefined],
    ["a part of a cent", { amountCents: 2500.5 }, undefined],
  ])("%s answers 400, with no row and no Stripe request", async (_name, body, error) => {
    const o = org();
    const res = await topup(o, body);
    expect(res.status).toBe(400);
    if (error) expect(res.body.error).toBe(error);
    expect(attempts(o)).toEqual([]);
    expect(stripe.requests).toEqual([]);
  });

  it("no saved card answers 400 and saves no attempt", async () => {
    const o = org({ card: false });
    expect((await topup(o)).status).toBe(400);
    expect(attempts(o)).toEqual([]);
    expect(stripe.requests).toEqual([]);
  });

  it("the same key after success answers alreadyApplied without asking Stripe, in any letter case", async () => {
    const o = org();
    const key = randomUUID();
    await topup(o, { key });
    stripe.requests = [];

    for (const sent of [key, key.toUpperCase()]) {
      expect(await topup(o, { key: sent })).toEqual({
        status: 200,
        body: { status: "succeeded", paymentIntentId: "pi_1", alreadyApplied: true },
      });
    }
    expect(stripe.requests).toEqual([]);
    expect(balance(o)).toBe(2500);
  });

  it.each(["finished", "unfinished"])("another amount for a %s key answers 409 without a Stripe request", async (state) => {
    const o = org();
    const key = randomUUID();
    if (state === "unfinished") stripe.post = "500-nothing";
    await topup(o, { key });
    stripe.requests = [];

    const res = await topup(o, { key, amountCents: 5000 });

    expect(res).toMatchObject({ status: 409, body: { error: "topup_amount_mismatch" } });
    expect(stripe.requests).toEqual([]);
    expect(attempts(o)).toHaveLength(1);
  });

  it("a new key while one is unfinished gets that one back, and nothing is sent to Stripe", async () => {
    const o = org();
    const key = await unfinished(o);

    const res = await topup(o, { amountCents: 5000 });

    expect(res).toMatchObject({ status: 409, body: { error: "topup_unfinished", key, amountCents: 2500 } });
    expect(stripe.requests).toEqual([]);
    expect(attempts(o)).toHaveLength(1);
  });

  it("the same key while Stripe holds the first answer: the list finds the payment, one credit", async () => {
    const o = org();
    const key = randomUUID();
    const held = holdCreate();
    const first = topup(o, { key });
    const release = await held;

    expect(await topup(o, { key })).toMatchObject({ status: 200, body: { status: "succeeded" } });
    release();

    expect((await first).status).toBe(200);
    expect(creates()).toHaveLength(1);
    expect(balance(o)).toBe(2500);
    expect(audits(o)).toHaveLength(1);
  });

  it("the same key while the payment is not listed yet: 409 key in use stays pending, a new key is turned away", async () => {
    const o = org();
    const key = randomUUID();
    const held = holdCreate();
    const first = topup(o, { key });
    const release = await held;
    const made = stripe.intents.splice(0);

    const second = await topup(o, { key });

    expect(second).toMatchObject({ status: 202, body: { status: "pending" } });
    expect(await topup(o)).toMatchObject({ status: 409, body: { error: "topup_unfinished", key } });
    expect(kinds(o)).toEqual(["TOPUP_PENDING"]);
    stripe.intents.push(...made);
    release();
    expect((await first).status).toBe(200);
    expect(stripe.intents).toHaveLength(1);
    expect(balance(o)).toBe(2500);
  });

  it("the answer is lost on every library retry: the same key finds the payment and credits it once", async () => {
    const o = org();
    const key = randomUUID();
    stripe.post = "drop-after";
    expect(await topup(o, { key })).toMatchObject({ status: 202, body: { status: "pending" } });
    expect(creates().length).toBeGreaterThan(1);
    expect(new Set(creates().map((r) => r.key)).size).toBe(1);
    expect(balance(o)).toBe(0);
    stripe.post = "ok";
    stripe.requests = [];

    const res = await topup(o, { key });

    expect(res).toEqual({ status: 200, body: { status: "succeeded", paymentIntentId: "pi_1" } });
    expect(creates()).toEqual([]);
    expect(stripe.intents).toHaveLength(1);
    expect(balance(o)).toBe(2500);
  });

  it("a 500 after charging is found by listing; a 500 with nothing charged stays pending", async () => {
    const charged = org();
    const notCharged = org();
    const [a, b] = [randomUUID(), randomUUID()];
    stripe.post = "500-after";
    expect((await topup(charged, { key: a })).status).toBe(202);
    stripe.post = "500-nothing";
    expect((await topup(notCharged, { key: b })).status).toBe(202);
    // The same key replays the 500.
    stripe.post = "ok";
    expect((await topup(charged, { key: a })).status).toBe(200);
    expect((await topup(notCharged, { key: b })).status).toBe(202);
    expect(balance(charged)).toBe(2500);
    expect(balance(notCharged)).toBe(0);
    expect(kinds(notCharged)).toEqual(["TOPUP_PENDING"]);
    expect(stripe.intents).toHaveLength(1);
  });

  it("a retry sends exactly what the first try sent, although the saved card has changed", async () => {
    const o = org();
    const key = randomUUID();
    stripe.post = "500-nothing";
    await topup(o, { key });
    await (prisma as any).tenantProvisioning.updateMany({
      where: { organizationId: o.id },
      data: { defaultPaymentMethodId: "pm_new", stripeCustomerId: "cus_new" },
    });
    stripe.keyed.clear();
    stripe.post = "ok";

    expect((await topup(o, { key })).status).toBe(200);

    const [first, second] = creates();
    expect(Object.fromEntries(second.params)).toEqual(Object.fromEntries(first.params));
    expect(second.key).toBe(first.key);
  });
});

describe("a retry lists before it creates", () => {
  it.each(["500", "drop", "401", "429", "garbage"] as const)(
    "a list that fails (%s) never leads to a create, before or after 23 hours",
    async (list) => {
      const o = org();
      const key = await unfinished(o);
      stripe.list = list;

      for (const ms of [HOUR, 30 * HOUR]) {
        await age(o, ms);
        expect(await topup(o, { key })).toMatchObject({ status: 202, body: { status: "pending" } });
      }

      expect(creates()).toEqual([]);
      expect(kinds(o)).toEqual(["TOPUP_PENDING"]);
    }
  );

  /** 150 other payments by the same customer, newer than ours. */
  const crowd = (o: Org) => {
    for (let i = 0; i < 150; i++) {
      stripe.intents.push({ id: `pi_other_${i}`, customer: o.customer, status: "succeeded", created: Math.floor(Date.now() / 1000), metadata: {} });
    }
  };

  it("finds the payment on the second page of the list", async () => {
    const o = org();
    const key = randomUUID();
    stripe.post = "500-after";
    await topup(o, { key });
    crowd(o);
    stripe.post = "ok";
    stripe.requests = [];

    expect((await topup(o, { key })).status).toBe(200);
    expect(creates()).toEqual([]);
    expect(balance(o)).toBe(2500);
  });

  it("a second page that fails never leads to a create", async () => {
    const o = org();
    const key = randomUUID();
    stripe.post = "500-after";
    await topup(o, { key });
    crowd(o);
    stripe.post = "ok";
    stripe.list = "page2-500";
    stripe.requests = [];
    await age(o, 30 * HOUR);

    expect((await topup(o, { key })).status).toBe(202);
    expect(creates()).toEqual([]);
    expect(kinds(o)).toEqual(["TOPUP_PENDING"]);
  });

  it("a minute under 22 hours, a payment never made is sent again with the same key", async () => {
    const o = org();
    const key = await unfinished(o);
    await age(o, 22 * HOUR - MINUTE);

    expect((await topup(o, { key })).status).toBe(200);
    expect(creates().map((r) => r.key)).toEqual([`topup:${o.id}:${key}`]);
    expect(balance(o)).toBe(2500);
  });

  it("in the hour before it expires nothing is sent any more", async () => {
    const o = org();
    const key = await unfinished(o);
    await age(o, 22 * HOUR + MINUTE);

    expect((await topup(o, { key })).status).toBe(202);
    expect(creates()).toEqual([]);
    expect(kinds(o)).toEqual(["TOPUP_PENDING"]);
  });

  it("a minute over 23 hours it expires instead, stays expired, and a new key works", async () => {
    const o = org();
    const key = await unfinished(o);
    await age(o, 23 * HOUR + MINUTE);

    expect(await topup(o, { key })).toMatchObject({ status: 422, body: { status: "expired" } });
    expect(creates()).toEqual([]);
    expect(kinds(o)).toEqual(["TOPUP_EXPIRED"]);
    stripe.requests = [];
    expect(await topup(o, { key })).toMatchObject({ status: 422, body: { status: "expired" } });
    expect(stripe.requests).toEqual([]);
    expect((await topup(o)).status).toBe(200);
    expect(balance(o)).toBe(2500);
  });

  it("30 hours later, Stripe's keys gone, a payment made earlier is credited and not made again", async () => {
    const o = org();
    const key = randomUUID();
    stripe.post = "500-after";
    await topup(o, { key });
    await age(o, 30 * HOUR);
    stripe.intents[0].created -= 30 * 3600;
    stripe.keyed.clear();
    stripe.post = "ok";
    stripe.requests = [];

    expect((await topup(o, { key })).status).toBe(200);
    expect(creates()).toEqual([]);
    expect(balance(o)).toBe(2500);
  });

  it("a customer that Stripe doesn't have: no payments, so pending at first and expired after 23 hours", async () => {
    const o = org();
    const key = await unfinished(o);
    stripe.list = "missing";
    stripe.post = "404";

    expect((await topup(o, { key })).status).toBe(202);
    await age(o, 30 * HOUR);
    expect(await topup(o, { key })).toMatchObject({ status: 422, body: { status: "expired" } });
  });
});

describe("declines and unknown outcomes", () => {
  it("a declined card: Stripe's text and code, the same answer again without a request, a new key works", async () => {
    const o = org();
    const key = randomUUID();
    stripe.post = "card";
    const declined = { status: 422, body: { status: "declined", error: "Your card was declined.", code: "card_declined" } };
    expect(await topup(o, { key })).toEqual(declined);
    stripe.requests = [];
    expect(await topup(o, { key })).toEqual(declined);
    expect(stripe.requests).toEqual([]);
    expect(balance(o)).toBe(0);
    stripe.post = "ok";
    expect((await topup(o)).status).toBe(200);
    expect(balance(o)).toBe(2500);
  });

  it("a payment that needs authentication is cancelled and then declined", async () => {
    const o = org();
    stripe.post = "requires_action";

    const res = await topup(o);

    expect(res).toMatchObject({ status: 422, body: { status: "declined", code: "authentication_required" } });
    expect(stripe.intents[0].status).toBe("canceled");
    expect(kinds(o)).toEqual(["TOPUP_DECLINED"]);
  });

  it("if that cancel fails the attempt stays pending, and the next press cancels it", async () => {
    const o = org();
    const key = randomUUID();
    stripe.post = "requires_action";
    stripe.cancelFails = true;
    expect((await topup(o, { key })).status).toBe(202);
    expect(kinds(o)).toEqual(["TOPUP_PENDING"]);
    stripe.cancelFails = false;

    expect((await topup(o, { key })).status).toBe(422);
    expect(stripe.intents).toHaveLength(1);
    expect(stripe.intents[0].status).toBe("canceled");
  });

  it("a retry that finds a payment without a method cancels it before saying that nothing was charged", async () => {
    const o = org();
    const key = randomUUID();
    stripe.post = "500-after";
    await topup(o, { key });
    stripe.intents[0].status = "requires_payment_method";
    stripe.cancelFails = true;
    expect((await topup(o, { key })).status).toBe(202);
    expect(kinds(o)).toEqual(["TOPUP_PENDING"]);

    stripe.cancelFails = false;
    expect((await topup(o, { key })).status).toBe(422);
    expect(stripe.intents.map((i) => i.status)).toEqual(["canceled"]);
  });

  it("a payment left without a method is declined; one still processing is pending", async () => {
    const a = org();
    stripe.post = "requires_payment_method";
    expect((await topup(a)).status).toBe(422);
    const b = org();
    stripe.post = "processing";
    expect((await topup(b)).status).toBe(202);
    expect(kinds(b)).toEqual(["TOPUP_PENDING"]);
    expect(balance(b)).toBe(0);
  });

  it.each(["invalid", "404"] as const)("a request refused as %s: declined on the first try, without Stripe's text", async (post) => {
    const o = org();
    stripe.post = post;
    const res = await topup(o);
    expect(res).toMatchObject({ status: 422, body: { status: "declined", error: expect.stringMatching(/nothing was charged/) } });
    expect(kinds(o)).toEqual(["TOPUP_DECLINED"]);
  });

  it.each(["invalid", "404"] as const)("the same %s answer on a retry proves nothing: pending", async (post) => {
    const o = org();
    const key = await unfinished(o);
    stripe.post = post;
    expect((await topup(o, { key })).status).toBe(202);
    expect(kinds(o)).toEqual(["TOPUP_PENDING"]);
  });

  it.each(["401", "429", "in-use", "idempotency", "500-nothing"] as const)(
    "a %s answer to the create is pending, and says it won't be charged twice",
    async (post) => {
      const o = org();
      stripe.post = post;
      const res = await topup(o);
      expect(res).toMatchObject({ status: 202, body: { status: "pending", error: expect.stringMatching(/won't be charged twice/) } });
      expect(res.body.code).toBeUndefined();
      expect(kinds(o)).toEqual(["TOPUP_PENDING"]);
      // What is logged says what kind of failure it was.
      expect(inspect(h.logs, { depth: 10 })).toContain("req_1");
    }
  );
});

describe("onboarding's first top-up", () => {
  it("charges once, whatever key is sent afterwards", async () => {
    const o = org();
    expect((await topup(o, { firstTopUp: true })).status).toBe(200);
    stripe.requests = [];

    const res = await topup(o, { firstTopUp: true });

    expect(res).toMatchObject({ status: 200, body: { status: "succeeded", alreadyApplied: true } });
    expect(stripe.requests).toEqual([]);
    expect(balance(o)).toBe(2500);
  });

  it("can charge after a decline", async () => {
    const o = org();
    stripe.post = "card";
    await topup(o, { firstTopUp: true });
    stripe.post = "ok";
    expect((await topup(o, { firstTopUp: true })).status).toBe(200);
    expect(balance(o)).toBe(2500);
  });
});

describe("who may top up", () => {
  it.each([
    ["a member", { role: "MEMBER" }, 403],
    ["a suspended organisation", { status: "SUSPENDED" }, 402],
    ["a cancelled organisation", { status: "CANCELED" }, 402],
    ["an overdue organisation", { status: "PAST_DUE" }, 402],
    ["an organisation marked for deletion", { marked: true }, 402],
  ])("%s gets %s: no row and no Stripe request", async (_name, options, status) => {
    const o = org(options as never);
    const before = db.snapshot();
    expect((await topup(o)).status).toBe(status);
    expect(db.snapshot()).toEqual(before);
    expect(stripe.requests).toEqual([]);
  });
});

describe("tenant isolation", () => {
  it("another organisation that sends the same key gets its own attempt and learns nothing", async () => {
    const a = org();
    const b = org();
    const key = randomUUID();
    await topup(a, { key });
    const before = attempts(a);

    const res = await topup(b, { key });

    expect(res).toEqual({ status: 200, body: { status: "succeeded", paymentIntentId: "pi_2" } });
    expect(creates().at(-1)!.params.get("customer")).toBe(b.customer);
    expect(attempts(a)).toEqual(before);
    expect([balance(a), balance(b)]).toEqual([2500, 2500]);
  });

  it("one organisation's unfinished attempt is neither shown to nor blocks another", async () => {
    const a = org();
    const b = org();
    const key = await unfinished(a);
    const res = await topup(b, { key, amountCents: 5000 });
    expect(res.status).toBe(200);
    expect(kinds(a)).toEqual(["TOPUP_PENDING"]);
    expect(balance(a)).toBe(0);
  });

  it("a signed success naming another organisation's attempt credits nobody", async () => {
    const a = org();
    const b = org();
    const key = await unfinished(a);
    const event = payment(a, key);
    event.metadata.organizationId = b.id;

    expect(await deliver("payment_intent.succeeded", event)).toBe(200);

    expect([balance(a), balance(b)]).toEqual([0, 0]);
    expect(kinds(a)).toEqual(["TOPUP_PENDING"]);
    expect(db.rows("auditLog")).toEqual([]);
  });

  it("a signed failure naming another organisation's attempt declines nothing", async () => {
    const a = org();
    const b = org();
    const key = await unfinished(a);
    const event = payment(a, key, { status: "requires_payment_method" });
    event.metadata.organizationId = b.id;

    expect(await deliver("payment_intent.payment_failed", event)).toBe(200);
    expect(kinds(a)).toEqual(["TOPUP_PENDING"]);
    expect(attempts(b)).toEqual([]);
  });
});

// ── The webhook ─────────────────────────────────────────────────────────────

describe("payment_intent.succeeded", () => {
  it("before the route's answer: credited once, and the route doesn't call it an earlier payment", async () => {
    const o = org();
    const held = holdCreate();
    const request = topup(o);
    const release = await held;

    expect(await deliver("payment_intent.succeeded", stripe.intents[0])).toBe(200);
    expect(balance(o)).toBe(2500);
    release();

    expect(await request).toEqual({ status: 200, body: { status: "succeeded", paymentIntentId: "pi_1" } });
    expect(balance(o)).toBe(2500);
    expect(audits(o)).toHaveLength(1);
  });

  it("after the route's answer, and again as another event: nothing more", async () => {
    const o = org();
    await topup(o);
    for (const id of ["evt_x", "evt_x", "evt_y"]) {
      expect(await deliver("payment_intent.succeeded", stripe.intents[0], id)).toBe(200);
    }
    expect(balance(o)).toBe(2500);
    expect(audits(o)).toHaveLength(1);
  });

  it.each(["TOPUP_DECLINED", "TOPUP_EXPIRED"])("a late success after %s is credited once", async (kind) => {
    const o = org();
    const key = await unfinished(o);
    await (prisma as any).creditTransaction.updateMany({ where: { organizationId: o.id }, data: { kind } });

    await deliver("payment_intent.succeeded", payment(o, key));
    await deliver("payment_intent.succeeded", payment(o, key));

    expect(balance(o)).toBe(2500);
    expect(kinds(o)).toEqual(["TOPUP"]);
    expect(audits(o)).toHaveLength(1);
  });

  it.each([
    ["another amount", { amount_received: 100 }],
    ["another currency", { currency: "eur" }],
    ["no attempt id (the old code's payments)", { metadata: null }],
    ["another kind of payment", { metadata: { kind: "other" } }],
    ["a status that isn't succeeded", { status: "processing" }],
  ])("%s credits nothing", async (_name, more) => {
    const o = org();
    const key = await unfinished(o);
    const event = payment(o, key, more);
    if (_name.startsWith("no attempt")) event.metadata = { organizationId: o.id, kind: "credits-topup" } as never;

    expect(await deliver("payment_intent.succeeded", event)).toBe(200);

    expect(balance(o)).toBe(0);
    expect(kinds(o)).toEqual(["TOPUP_PENDING"]);
    expect(audits(o)).toEqual([]);
  });

  it("a payment of another amount found by the route stays pending", async () => {
    const o = org();
    const key = randomUUID();
    stripe.post = "500-after";
    await topup(o, { key });
    stripe.intents[0].amount_received = 100;
    stripe.post = "ok";
    expect((await topup(o, { key })).status).toBe(202);
    expect(balance(o)).toBe(0);
  });

  it("an organisation marked for deletion meanwhile is credited, with a row for an operator", async () => {
    const o = org();
    const key = await unfinished(o);
    await (prisma as any).organization.updateMany({ where: { id: o.id }, data: { gdprDeletedAt: new Date() } });

    await deliver("payment_intent.succeeded", payment(o, key));

    expect(balance(o)).toBe(2500);
    expect(audits(o, "GDPR_LATE_TOPUP")).toMatchObject([{ actorType: "SYSTEM", target: "pi_event" }]);
  });
});

describe("the credit can't be saved", () => {
  it("after the charge: nothing is half written, and the retry credits once", async () => {
    const o = org();
    const key = randomUUID();
    db.failOnce("auditLog", "create");

    expect((await topup(o, { key })).status).toBe(202);
    expect(balance(o)).toBe(0);
    expect(kinds(o)).toEqual(["TOPUP_PENDING"]);

    expect((await topup(o, { key })).status).toBe(200);
    expect(balance(o)).toBe(2500);
    expect(audits(o)).toHaveLength(1);
    expect(stripe.intents).toHaveLength(1);
  });

  it("by webhook: 500, and the next delivery credits once", async () => {
    const o = org();
    const key = await unfinished(o);
    db.failOnce("creditLedger", "update");

    expect(await deliver("payment_intent.succeeded", payment(o, key), "evt_again")).toBe(500);
    expect(balance(o)).toBe(0);
    expect(await deliver("payment_intent.succeeded", payment(o, key), "evt_again")).toBe(200);
    expect(balance(o)).toBe(2500);
  });
});

describe("payment_intent.payment_failed", () => {
  const failed = (intent: Row) => ({
    ...intent,
    status: "requires_payment_method",
    last_payment_error: { type: "card_error", code: "insufficient_funds", message: "Your card has insufficient funds." },
  });

  it("before the route's own decline: one decline, and the route answers with the stored text", async () => {
    const o = org();
    stripe.post = "card";
    const held = holdCreate();
    const request = topup(o);
    const release = await held;

    expect(await deliver("payment_intent.payment_failed", failed(stripe.intents[0]))).toBe(200);
    expect(kinds(o)).toEqual(["TOPUP_DECLINED"]);
    release();

    expect(await request).toEqual({
      status: 422,
      body: { status: "declined", error: "Your card has insufficient funds.", code: "insufficient_funds" },
    });
    expect(balance(o)).toBe(0);
  });

  it("after the route's decline it changes nothing", async () => {
    const o = org();
    stripe.post = "card";
    await topup(o);
    const before = attempts(o);
    await deliver("payment_intent.payment_failed", failed(stripe.intents[0]));
    expect(attempts(o)).toEqual(before);
  });

  it("after a success it takes nothing back", async () => {
    const o = org();
    await topup(o);
    await deliver("payment_intent.payment_failed", failed(stripe.intents[0]));
    expect(kinds(o)).toEqual(["TOPUP"]);
    expect(balance(o)).toBe(2500);
  });

  it("keeps Stripe's other messages out of what the customer is shown", async () => {
    const o = org();
    const key = await unfinished(o);
    await deliver("payment_intent.payment_failed", payment(o, key, {
      status: "requires_payment_method",
      last_payment_error: { type: "api_error", ...LEAK },
    }));
    const res = await topup(o, { key });
    expect(res).toMatchObject({ status: 422, body: { status: "declined" } });
    expect(res.body.code).toBeUndefined();
  });
});

describe("money going back leaves one audit row", () => {
  const EVENTS: [string, string, (pi: Row) => Row, object][] = [
    ["charge.refunded", "credits.topup.refunded", (pi) => ({ id: "ch_1", payment_intent: pi.id, amount_refunded: 1000, metadata: pi.metadata }), { amountRefundedCents: 1000, takenOffCents: 1000 }],
    ["refund.failed", "credits.topup.refund_failed", (pi) => ({ id: "re_1", payment_intent: pi.id, amount: 1000 }), { amountCents: 1000 }],
    ["charge.dispute.created", "credits.topup.disputed", (pi) => ({ id: "dp_1", payment_intent: pi.id, amount: 2500 }), { amountCents: 2500 }],
  ];

  it.each(EVENTS.slice(1))("%s, also when delivered twice, and the balance stays", async (type, action, object, metadata) => {
    const o = org();
    await topup(o);
    const rows = attempts(o);

    expect(await deliver(type, object(stripe.intents[0]), `evt_${type}`)).toBe(200);
    expect(await deliver(type, object(stripe.intents[0]), `evt_${type}`)).toBe(200);

    expect(audits(o, action)).toEqual([expect.objectContaining({ actorType: "SYSTEM", target: "pi_1", metadata })]);
    expect(balance(o)).toBe(2500);
    expect(attempts(o)).toEqual(rows);
  });

  it("charge.refunded: the audit row says what was taken off", async () => {
    const [type, action, object, metadata] = EVENTS[0];
    const o = org();
    await topup(o);
    await deliver(type, object(stripe.intents[0]));
    expect(audits(o, action)).toEqual([expect.objectContaining({ actorType: "SYSTEM", target: "pi_1", metadata })]);
  });

  it.each(EVENTS)("%s: the row goes to the organisation that was credited, whatever the metadata says", async (type, action, object) => {
    const a = org();
    const b = org();
    await topup(a);
    const forged = { ...stripe.intents[0], metadata: { organizationId: b.id, kind: "credits-topup" } };
    await deliver(type, object(forged));
    expect(audits(a, action)).toHaveLength(1);
    expect(audits(b, action)).toEqual([]);
  });

  it.each(EVENTS)("%s of a payment that isn't a top-up writes nothing", async (type, _action, object) => {
    expect(await deliver(type, object({ id: "pi_invoice", metadata: {} }))).toBe(200);
    expect(db.rows("auditLog")).toEqual([]);
  });

  it.each(EVENTS)("%s: a failed audit write answers 500 and the next delivery writes it", async (type, action, object) => {
    const o = org();
    await topup(o);
    db.failOnce("auditLog", "create");
    expect(await deliver(type, object(stripe.intents[0]), "evt_r")).toBe(500);
    expect(await deliver(type, object(stripe.intents[0]), "evt_r")).toBe(200);
    expect(audits(o, action)).toHaveLength(1);
  });

  // These events carry no metadata: the payment is read from Stripe.
  it.each(EVENTS.slice(1))("%s of a paid top-up that isn't credited yet leaves an audit row", async (type, action, object) => {
    const o = org();
    stripe.post = "500-after";
    await topup(o);
    await deliver(type, object(stripe.intents[0]));
    expect(audits(o, action)).toHaveLength(1);
  });
});

describe("a refund made in Stripe takes its part of the credit off once (CAL-235)", () => {
  const refund = (total: number, pi: Row = stripe.intents[0], id?: string) =>
    deliver("charge.refunded", { id: "ch_1", payment_intent: pi.id, amount_refunded: total, metadata: pi.metadata }, id);
  const refunds = (o: Org) => attempts(o).filter((r) => r.kind === "REFUND").map((r) => r.amountCents);

  it("in parts, repeated and in the wrong order", async () => {
    const o = org();
    await topup(o);
    const [credit] = attempts(o);
    await refund(1000, undefined, "evt_a");
    await refund(1000, undefined, "evt_a");
    await refund(1000);
    expect(balance(o)).toBe(1500);
    await refund(2500);
    await refund(1000);
    expect(balance(o)).toBe(0);
    expect(refunds(o)).toEqual([-1000, -1500]);
    expect(attempts(o).at(-1)).toMatchObject({ ref: "pi_1", balanceAfterCents: 0 });
    expect(audits(o, "credits.topup.refunded")).toHaveLength(2);
    // The payment itself stays, and still counts as the first top-up.
    expect(attempts(o)[0]).toEqual(credit);
    expect(db.rows("creditLedger").find((l) => l.organizationId === o.id)?.lifetimeAddedCents).toBe(2500);
  });

  it("goes below zero, never takes more than was paid, and leaves other top-ups alone", async () => {
    const o = org();
    await topup(o);
    await (prisma as any).creditLedger.updateMany({ where: { organizationId: o.id }, data: { balanceCents: 100 } });
    await refund(9999);
    expect(balance(o)).toBe(-2400);
    await topup(o);
    expect(balance(o)).toBe(100);
  });

  it("before the credit: credited first, so the late payment event adds nothing", async () => {
    const o = org();
    stripe.post = "500-after";
    await topup(o);
    expect(balance(o)).toBe(0);
    expect(await refund(1000)).toBe(200);
    expect(balance(o)).toBe(1500);
    await deliver("payment_intent.succeeded", stripe.intents[0]);
    expect(balance(o)).toBe(1500);
    expect(kinds(o)).toEqual(["TOPUP", "REFUND"]);
  });

  it("of a top-up that can't be credited: only an audit row", async () => {
    const o = org();
    await topup(o);
    stripe.intents.push({ ...stripe.intents[0], id: "pi_old", metadata: { organizationId: o.id, kind: "credits-topup" } });
    await refund(1000, stripe.intents[1]);
    expect(balance(o)).toBe(2500);
    expect(audits(o, "credits.topup.refunded")).toEqual([expect.objectContaining({ metadata: { amountRefundedCents: 1000 } })]);
  });

  it("before the credit, with the charge's own metadata gone: still taken off", async () => {
    const o = org();
    stripe.post = "500-after";
    await topup(o);
    await refund(2500, { ...stripe.intents[0], metadata: {} });
    await deliver("payment_intent.succeeded", stripe.intents[0]);
    expect(balance(o)).toBe(0);
  });

  it("again after one that failed: Stripe's lower total first, then the new one", async () => {
    const o = org();
    await topup(o);
    await refund(1000);
    await refund(0);
    await refund(1000);
    expect(balance(o)).toBe(1500);
    await refund(1500);
    expect(balance(o)).toBe(1000);
  });

  it("of a second payment for one attempt: only an audit row, the first one's credit stays", async () => {
    const o = org();
    await topup(o);
    stripe.intents.push({ ...stripe.intents[0], id: "pi_second" });
    await refund(2500, stripe.intents[1]);
    expect(balance(o)).toBe(2500);
    expect(audits(o, "credits.topup.refunded")).toEqual([expect.objectContaining({ target: "pi_second" })]);
  });

  it("of a closed organisation is taken off as well", async () => {
    const o = org();
    await topup(o);
    await (prisma as any).organization.update({ where: { id: o.id }, data: { gdprDeletedAt: new Date() } });
    await refund(2500);
    expect(balance(o)).toBe(0);
  });

  it.each(["creditLedger.update", "creditTransaction.create", "auditLog.create"])("%s fails: 500, and the next delivery takes it off", async (write) => {
    const o = org();
    await topup(o);
    const [model, op] = write.split(".");
    db.failOnce(model, op);
    expect(await refund(1000, undefined, "evt_f")).toBe(500);
    expect(await refund(1000, undefined, "evt_f")).toBe(200);
    expect(balance(o)).toBe(1500);
    expect(refunds(o)).toEqual([-1000]);
  });

  it("the report shows a refund that isn't taken off, and one that failed after it was", async () => {
    const o = org();
    await topup(o);
    const [pi] = stripe.intents;
    pi.latest_charge = { amount_refunded: 1000 };
    expect((await buildTopupReport()).join("\n")).toContain("REFUNDED 1000, CREDIT NOT TAKEN OFF 1000 |");
    await refund(1000);
    expect((await buildTopupReport()).join("\n")).not.toContain("TAKEN OFF");
    pi.latest_charge = { amount_refunded: 0 };
    expect((await buildTopupReport()).join("\n")).toContain("TOO MUCH TAKEN OFF 1000 |");
  });
});

// ── The report ──────────────────────────────────────────────────────────────

describe("topupReport", () => {
  const NOW = Date.now();
  let n = 0;
  const paid = (o: Org, more: Row = {}, metadata: Row = {}) => {
    const intent = {
      id: `pi_r${++n}`,
      status: "succeeded",
      currency: "usd",
      amount_received: 2500,
      created: 1_700_000_000 + n * 10_000,
      metadata: { organizationId: o.id, kind: "credits-topup", ...metadata },
      ...more,
    };
    stripe.intents.push(intent);
    return intent;
  };
  const line = (lines: string[], id: string) => lines.find((l) => l.split(" | ")[2] === id);
  const ledger = (o: Org, cents: number) =>
    db.seed("creditLedger", { id: `l-${o.id}`, organizationId: o.id, balanceCents: cents, lifetimeAddedCents: cents });
  const audited = (o: Org, id: string) =>
    db.seed("auditLog", { id: `a-${id}`, organizationId: o.id, action: "credits.topup", metadata: { paymentIntentId: id } });

  it("marks what is wrong, only lists at Stripe and writes nothing", async () => {
    const good = org();
    const short = org();
    const lostAudit = org();
    const doubled = org();
    const fine = paid(good);
    ledger(good, 2500);
    audited(good, fine.id);
    const missing = paid(short);
    const check = paid(lostAudit);
    ledger(lostAudit, 2500);
    const t = 1_800_000_000;
    const one = paid(doubled, { created: t });
    const two = paid(doubled, { created: t + 3600 });
    const later = paid(doubled, { created: t + 3600 + 3601 });
    ledger(doubled, 7500);
    for (const p of [one, two, later]) audited(doubled, p.id);
    const newer = org();
    const uncredited = paid(newer, {}, { topupId: "topup:x:1" });
    const refunded = paid(good, { latest_charge: { amount_refunded: 700, disputed: true } });
    audited(good, refunded.id);
    stripe.intents.push({ id: "pi_failed", status: "requires_payment_method", metadata: { organizationId: good.id, kind: "credits-topup" }, created: 1 });
    stripe.intents.push({ id: "pi_invoice", status: "succeeded", metadata: {}, created: 1 });
    const stuck = org();
    await unfinished(stuck);
    await age(stuck, 25 * HOUR);
    const recent = org();
    await unfinished(recent);
    const before = db.snapshot();
    const writes = db.writes.length;
    stripe.requests = [];

    const lines = await buildTopupReport(NOW);

    expect(line(lines, fine.id)).toBeUndefined();
    expect(line(lines, missing.id)).toMatch(/^NOT CREDITED \|/);
    expect(line(lines, check.id)).toMatch(/^CHECK \|/);
    expect(line(lines, one.id)).toMatch(/^POSSIBLE DOUBLE CHARGE \|/);
    expect(line(lines, two.id)).toMatch(/^POSSIBLE DOUBLE CHARGE \|/);
    expect(line(lines, later.id)).toBeUndefined();
    expect(line(lines, uncredited.id)).toMatch(/^NOT CREDITED \|/);
    expect(line(lines, refunded.id)).toMatch(/^REFUNDED 700, DISPUTED \|/);
    expect(lines.join("\n")).not.toMatch(/pi_failed|pi_invoice/);
    expect(lines.filter((l) => l.startsWith("UNFINISHED"))).toEqual([expect.stringContaining(`| ${stuck.id} |`)]);
    expect(lines.join("\n")).not.toMatch(/@|cus_|pm_|sk_test/);
    expect(new Set(stripe.requests.map((r) => `${r.method} ${r.path}`))).toEqual(new Set(["GET /v1/payment_intents"]));
    expect(db.writes.length).toBe(writes);
    expect(db.snapshot()).toEqual(before);
  });

  it("throws, so that the script exits 1, when Stripe can't be listed", async () => {
    stripe.list = "500";
    await expect(buildTopupReport(NOW)).rejects.toBeDefined();
  });
});

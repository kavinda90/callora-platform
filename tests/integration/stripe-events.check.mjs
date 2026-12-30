// CAL-026 real-database check: claims on Stripe events and the subscription sync
// need real locking, which the in-memory database can't show. The built billing
// service runs in its own processes against a migrated Postgres and a fake Stripe
// on loopback.
//
// Run after shared is built (with the generated client copied into shared/dist)
// and billing-service and campaign-service are built:
//
//   DATABASE_URL=postgresql://...@localhost:5432/... \
//     node tests/integration/stripe-events.check.mjs
//
// Use a throwaway database: campaign-service's daily job runs for every organisation in it.
//
// The name does not match tests/**/*.test.ts, so `npm run test:all` skips it.
// It never skips: without a local DATABASE_URL it exits 1.
//
// Three kinds of process: this file runs itself as a child with a kill timer; the
// child holds the fake Stripe and the assertions, and starts billing servers that
// it can kill halfway through an event.

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import http from "node:http";
import Module, { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
// Nothing here may leave this machine: not this process, not the ones it starts.
require("../_setup/network-guard.cjs");

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const CHILD_TIMEOUT_MS = 90_000;
const WAIT_TIMEOUT_MS = 10_000;
const SELF = fileURLToPath(import.meta.url);
const ROLE = process.env.CAL026_CHECK_ROLE ?? "parent";

function refuse(reason) {
  console.error(`stripe-events check: FAILED: ${reason}`);
  process.exit(1);
}

// Checked before anything is loaded: the Prisma client reads env files on load.
function assertLocalDatabase() {
  const raw = process.env.DATABASE_URL;
  if (!raw) refuse("DATABASE_URL is not set");
  let url;
  try {
    url = new URL(raw);
  } catch {
    refuse("DATABASE_URL is not a URL");
  }
  // A `host` query parameter overrides the host in the authority part.
  if (!LOCAL_HOSTS.has(url.hostname) || url.searchParams.has("host")) {
    refuse("DATABASE_URL must point at localhost; this check writes and deletes rows");
  }
}

function parent() {
  assertLocalDatabase();
  const child = spawnSync(process.execPath, [SELF], {
    env: { ...process.env, CAL026_CHECK_ROLE: "child" },
    stdio: "inherit",
    timeout: CHILD_TIMEOUT_MS,
    killSignal: "SIGKILL",
  });
  if (child.error?.code === "ETIMEDOUT") {
    refuse(`the process did not exit within ${CHILD_TIMEOUT_MS / 1000}s`);
  }
  if (child.status !== 0) refuse(`exit status ${child.status ?? child.signal}`);
  console.log("stripe-events check: PASSED");
}

// ── A billing server ────────────────────────────────────────────────────────

function server() {
  assertLocalDatabase();
  // A server whose parent died or was killed must not live on.
  process.on("disconnect", () => process.exit(0));

  // The real Stripe library, pointed at the fake on loopback.
  const load = Module._load;
  let patched;
  Module._load = function (request, ...rest) {
    const loaded = load.call(this, request, ...rest);
    if (request !== "stripe") return loaded;
    patched ??= class extends loaded {
      constructor(key, config) {
        super(key, {
          ...config,
          host: "127.0.0.1",
          port: Number(process.env.CAL026_STRIPE_PORT),
          protocol: "http",
        });
      }
    };
    return patched;
  };

  const { createApp } = require("../../services/billing-service/dist/app.js");
  const listener = createApp().listen(0, "127.0.0.1", () => process.send({ port: listener.address().port }));
}

// ── The assertions ──────────────────────────────────────────────────────────

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(what, probe) {
  const deadline = Date.now() + WAIT_TIMEOUT_MS;
  for (;;) {
    const value = await probe();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(20);
  }
}

/** Fake Stripe: answers with its state at the time a request arrives. */
function fakeStripe() {
  const subs = new Map();
  const invoices = new Map();
  const requests = [];
  let holds = [];

  const srv = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      const path = new URL(req.url, "http://stripe").pathname;
      const call = `${req.method} ${path}`;
      requests.push(call);
      const [, kind, id] = /^\/v1\/(subscriptions|invoices)\/([^/]+)$/.exec(path) ?? [];
      const found = (kind === "subscriptions" ? subs : invoices).get(id);
      if (found && req.method === "DELETE") found.status = "canceled";
      const status = found ? 200 : 404;
      // Taken now, so that a held answer is out of date when it arrives.
      const body = JSON.stringify(
        found
          ? { id, object: kind.slice(0, -1), ...found, items: { object: "list", data: [] } }
          : { error: { type: "invalid_request_error", code: "resource_missing", message: "no such" } }
      );
      const answer = (code = status, text = body) => {
        if (res.destroyed) return;
        res.writeHead(code, { "content-type": "application/json", "request-id": "req_1", "stripe-should-retry": "false" });
        res.end(text);
      };
      const hold = holds.find((h) => h.matches(call));
      if (!hold) return answer();
      holds = holds.filter((h) => h !== hold);
      hold.arrive({
        release: () => answer(),
        fail: () => answer(500, JSON.stringify({ error: { type: "api_error", message: "down" } })),
      });
    });
  });

  /** Holds the `nth` matching request from now on. */
  function hold(call, nth = 1) {
    let seen = 0;
    let arrive;
    const arrived = new Promise((resolve) => (arrive = resolve));
    holds.push({ matches: (c) => c === call && ++seen === nth, arrive });
    return { arrived };
  }

  return { srv, subs, invoices, requests, hold, reset: () => ((holds = []), (requests.length = 0)) };
}

async function child() {
  assertLocalDatabase();
  const billing = createRequire(require.resolve("../../services/billing-service/package.json"));
  const Stripe = billing("stripe");
  const prisma = require("../../shared/dist/prisma/index.js").default;

  const run = randomBytes(5).toString("hex");
  const secret = `whsec_cal026_${run}`;
  const tenantSecret = `tenant_cal071_${randomBytes(24).toString("hex")}`;
  const jwt = billing("jsonwebtoken");
  const signer = new Stripe("sk_test_cal026", { apiVersion: "2024-06-20" });
  const stripe = fakeStripe();
  await new Promise((resolve) => stripe.srv.listen(0, "127.0.0.1", resolve));

  const servers = [];
  async function startServer() {
    const proc = spawn(process.execPath, [SELF], {
      // Only what a server needs, so that nothing from the machine leaks in.
      env: {
        PATH: process.env.PATH,
        DATABASE_URL: process.env.DATABASE_URL,
        CAL026_CHECK_ROLE: "server",
        CAL026_STRIPE_PORT: String(stripe.srv.address().port),
        STRIPE_SECRET_KEY: "sk_test_cal026",
        STRIPE_WEBHOOK_SECRET: secret,
        SECRETS_BACKEND: "env",
        NODE_ENV: "test",
        NEXTAUTH_SECRET: tenantSecret,
      },
      stdio: ["ignore", "pipe", "pipe", "ipc"],
    });
    const s = { proc, output: "", port: 0 };
    proc.stdout.on("data", (c) => (s.output += c));
    proc.stderr.on("data", (c) => (s.output += c));
    proc.on("message", (m) => (s.port = m.port));
    servers.push(s);
    await until(`a server\n${s.output}`, () => s.port);
    return s;
  }
  async function kill(s) {
    const gone = new Promise((resolve) => s.proc.once("exit", resolve));
    s.proc.kill("SIGKILL");
    await gone;
  }

  const main = await startServer();

  async function deliver(id, type, object, to = main) {
    const payload = JSON.stringify({ id, object: "event", type, data: { object } });
    try {
      const res = await fetch(`http://127.0.0.1:${to.port}/api/billing/webhook`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "stripe-signature": signer.webhooks.generateTestHeaderString({ payload, secret }),
        },
        body: payload,
        signal: AbortSignal.timeout(WAIT_TIMEOUT_MS),
      });
      await res.arrayBuffer();
      return res.status;
    } catch {
      return "no answer";
    }
  }

  // ── Seeding ──
  const orgIds = [];
  const eventIds = [];
  let plan = await prisma.plan.findFirst();
  let ownPlan = false;
  if (!plan) {
    ownPlan = true;
    plan = await prisma.plan.create({
      data: { tier: "STARTER", name: "check", stripePriceId: `price_${run}`, monthlyCallQuota: 1, monthlyLeadQuota: 1, seatLimit: 1, priceCents: 1 },
    });
  }
  let n = 0;
  /** An organisation with a live subscription `sub` in the database and in Stripe. */
  async function seed({ org: orgStatus = "ACTIVE", status = "ACTIVE", stripeStatus = "active" } = {}) {
    const id = `cal026${run}${++n}`;
    orgIds.push(id);
    const sub = `sub_${id}`;
    await prisma.organization.create({ data: { id, name: id, status: orgStatus } });
    await prisma.subscription.create({
      data: { organizationId: id, planId: plan.id, status, stripeCustomerId: `cus_${id}`, stripeSubscriptionId: sub },
    });
    stripe.subs.set(sub, { status: stripeStatus, created: 1000, current_period_end: 1_900_000_000 });
    stripe.reset();
    const event = `evt_${id}`;
    eventIds.push(event);
    return { id, sub, event, object: { id: sub, object: "subscription", status: "active", metadata: { organizationId: id } } };
  }
  const UPDATED = "customer.subscription.updated";
  const state = async (id) => {
    const org = await prisma.organization.findUnique({ where: { id }, include: { subscription: true } });
    return [org.status, org.subscription.status];
  };
  const claim = (id) => prisma.stripeWebhookEvent.findUnique({ where: { id } });
  const age = (id, minutes) =>
    prisma.stripeWebhookEvent.update({ where: { id }, data: { receivedAt: new Date(Date.now() - minutes * 60_000) } });
  const reads = (sub) => stripe.requests.filter((c) => c === `GET /v1/subscriptions/${sub}`).length;
  const ten = (fn) => Array.from({ length: 10 }, (_, i) => fn(i));
  const count = (results, value) => results.filter((r) => r === value).length;

  /** Holds a row lock in another transaction until the returned function is called. */
  async function lockRow(table, column, value) {
    let release;
    let locked;
    const isLocked = new Promise((resolve) => (locked = resolve));
    const released = new Promise((resolve) => (release = resolve));
    const done = prisma.$transaction(
      async (tx) => {
        if (table === "Organization") await tx.$queryRaw`SELECT 1 FROM "Organization" WHERE id = ${value} FOR UPDATE`;
        else if (column === "id") await tx.$queryRaw`SELECT 1 FROM "StripeWebhookEvent" WHERE id = ${value} FOR UPDATE`;
        locked();
        await released;
      },
      { timeout: 30_000 }
    );
    await isLocked;
    return async () => {
      release();
      await done;
    };
  }
  const blockedOnLock = (many = 1) =>
    until("a server blocked on the lock", async () => {
      const [{ waiting }] = await prisma.$queryRaw`
        SELECT count(*)::int AS waiting FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock'`;
      return waiting >= many;
    });

  /** campaign-service's daily job, which billing-service tells that nobody has paid yet. */
  const answers = http.createServer((req, res) => {
    req.resume();
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ result: "unpaid" }));
  });
  await new Promise((resolve) => answers.listen(0, "127.0.0.1", resolve));
  process.env.BILLING_SERVICE_URL = `http://127.0.0.1:${answers.address().port}`;
  process.env.INTERNAL_SERVICE_TOKEN = randomBytes(24).toString("hex");
  const { trialExpiryWorker } = require("../../services/campaign-service/dist/workers/trialExpiryWorker.js");

  const cases = [];
  const check = (name, fn) => cases.push([name, fn]);

  check("ten deliveries at once: one run, and no 200 before it has finished", async () => {
    const s = await seed({ org: "PAST_DUE", status: "PAST_DUE" });
    const first = stripe.hold(`GET /v1/subscriptions/${s.sub}`);
    const answers = [];
    const sent = ten(() => deliver(s.event, UPDATED, s.object).then((r) => answers.push(r)));
    const held = await first.arrived;
    await until("nine answers", () => answers.length === 9);
    assert.deepEqual(answers, Array(9).fill(409));
    assert.equal(reads(s.sub), 1);
    assert.equal((await claim(s.event)).processedAt, null);
    held.release();
    await Promise.all(sent);
    assert.equal(count(answers, 200), 1);
    assert.deepEqual(await state(s.id), ["ACTIVE", "ACTIVE"]);
    assert.ok((await claim(s.event)).processedAt);
    stripe.reset();
    assert.equal(await deliver(s.event, UPDATED, s.object), 200);
    assert.deepEqual(stripe.requests, []);
  });

  // CAL-270. Both change the subscription first and then the organisation, whose lock holds
  // up whoever comes first. The other then waits for the subscription.
  for (const first of ["payment", "pause"]) {
    check(`a trial is paused while its payment is saved, the ${first} first: the account is open`, async () => {
      const s = await seed({ org: "TRIAL", status: "TRIALING" });
      await prisma.subscription.update({
        where: { organizationId: s.id },
        data: { stripeSubscriptionId: null, trialEndsAt: new Date(Date.now() - 60_000) },
      });
      const start = { payment: () => deliver(s.event, UPDATED, s.object), pause: () => trialExpiryWorker({}) };
      const release = await lockRow("Organization", "id", s.id);
      const one = start[first]();
      await blockedOnLock();
      const two = start[first === "payment" ? "pause" : "payment"]();
      await blockedOnLock(2);
      await release();
      const [paid, job] = first === "payment" ? await Promise.all([one, two]) : await Promise.all([two, one]);
      assert.equal(paid, 200);
      assert.deepEqual(await state(s.id), ["ACTIVE", "ACTIVE"]);
      const paused = first === "pause" ? 1 : 0;
      assert.equal(job.pastDued, paused);
      assert.equal(await prisma.auditLog.count({ where: { organizationId: s.id, action: "ORG_STATUS_PAST_DUE" } }), paused);
    });
  }

  check("a failure removes the claim, and the next delivery runs in full", async () => {
    const s = await seed({ org: "PAST_DUE", status: "PAST_DUE" });
    const first = stripe.hold(`GET /v1/subscriptions/${s.sub}`);
    const sent = deliver(s.event, UPDATED, s.object);
    (await first.arrived).fail();
    assert.equal(await sent, 500);
    assert.equal(await claim(s.event), null);
    assert.deepEqual(await state(s.id), ["PAST_DUE", "PAST_DUE"]);
    assert.equal(await deliver(s.event, UPDATED, s.object), 200);
    assert.deepEqual(await state(s.id), ["ACTIVE", "ACTIVE"]);
  });

  check("a claim 9 minutes old answers 409; at 11 minutes exactly one of ten takes over", async () => {
    const s = await seed({ org: "PAST_DUE", status: "PAST_DUE" });
    await prisma.stripeWebhookEvent.create({ data: { id: s.event, type: UPDATED } });
    await age(s.event, 9);
    assert.equal(await deliver(s.event, UPDATED, s.object), 409);
    assert.deepEqual(stripe.requests, []);
    await age(s.event, 11);
    const first = stripe.hold(`GET /v1/subscriptions/${s.sub}`);
    const answers = [];
    const sent = ten(() => deliver(s.event, UPDATED, s.object).then((r) => answers.push(r)));
    const held = await first.arrived;
    await until("nine answers", () => answers.length === 9);
    assert.deepEqual(answers, Array(9).fill(409));
    held.release();
    await Promise.all(sent);
    assert.equal(count(answers, 200), 1);
  });

  for (const outcome of ["finishes", "fails"]) {
    check(`a claim taken over: the first handler ${outcome} and doesn't touch the new claim`, async () => {
      const s = await seed();
      const first = stripe.hold(`GET /v1/subscriptions/${s.sub}`);
      const one = deliver(s.event, UPDATED, s.object);
      const heldOne = await first.arrived;
      await age(s.event, 11);
      const second = stripe.hold(`GET /v1/subscriptions/${s.sub}`);
      const two = deliver(s.event, UPDATED, s.object);
      const heldTwo = await second.arrived;
      const taken = await claim(s.event);
      if (outcome === "finishes") heldOne.release();
      else heldOne.fail();
      assert.equal(await one, outcome === "finishes" ? 200 : 500);
      const after = await claim(s.event);
      assert.ok(after, "the second delivery's claim is still there");
      assert.equal(after.processedAt, null);
      assert.equal(after.receivedAt.getTime(), taken.receivedAt.getTime());
      assert.equal(await deliver(s.event, UPDATED, s.object), 409);
      heldTwo.release();
      assert.equal(await two, 200);
      assert.ok((await claim(s.event)).processedAt);
    });
  }

  // A process that dies at each step. `stopAt` returns once the server is stuck there.
  const crashes = [
    ["before the first read from Stripe", async (s) => {
      const h = stripe.hold(`GET /v1/subscriptions/${s.sub}`);
      return { stopAt: () => h.arrived };
    }],
    ["inside the transaction, between the two tables", async (s) => {
      const unlock = await lockRow("Organization", "id", s.id);
      return { stopAt: blockedOnLock, cleanUp: unlock };
    }],
    ["between the transaction and the second read", async (s) => {
      const h = stripe.hold(`GET /v1/subscriptions/${s.sub}`, 2);
      return { stopAt: () => h.arrived };
    }],
    ["while attaching the metered items", async (s) => {
      const h = stripe.hold(`GET /v1/subscriptions/${s.sub}`, 3);
      return { stopAt: () => h.arrived };
    }],
    ["before the claim is marked as processed", async (s) => {
      // The claim can only be locked once it exists: hold the last read meanwhile.
      const h = stripe.hold(`GET /v1/subscriptions/${s.sub}`, 3);
      let unlock;
      return {
        stopAt: async () => {
          const held = await h.arrived;
          unlock = await lockRow("StripeWebhookEvent", "id", s.event);
          held.release();
          await blockedOnLock();
        },
        cleanUp: () => unlock(),
      };
    }],
  ];
  for (const [step, arrange] of crashes) {
    check(`a process that dies ${step}: 409 until 10 minutes, then processed`, async () => {
      // Stripe has moved to past_due, so every write is visible.
      const s = await seed({ stripeStatus: "past_due" });
      const doomed = await startServer();
      const { stopAt, cleanUp } = await arrange(s);
      const sent = deliver(s.event, UPDATED, s.object, doomed);
      await stopAt();
      await kill(doomed);
      await cleanUp?.();
      assert.equal(await sent, "no answer");
      assert.equal((await claim(s.event)).processedAt, null);
      const [org, sub] = await state(s.id);
      // Both tables or neither.
      assert.ok(org === sub, `organisation ${org}, subscription ${sub}`);
      assert.equal(await deliver(s.event, UPDATED, s.object), 409);
      await age(s.event, 11);
      stripe.reset();
      assert.equal(await deliver(s.event, UPDATED, s.object), 200);
      assert.deepEqual(await state(s.id), ["PAST_DUE", "PAST_DUE"]);
      assert.ok((await claim(s.event)).processedAt);
    });
  }

  for (const stale of ["active", "past_due"]) {
    check(`a stalled handler holding '${stale}' doesn't win over a later cancellation`, async () => {
      const s = await seed({ stripeStatus: stale });
      const first = stripe.hold(`GET /v1/subscriptions/${s.sub}`);
      const slow = deliver(s.event, UPDATED, { ...s.object, status: stale });
      const held = await first.arrived;
      stripe.subs.get(s.sub).status = "canceled";
      eventIds.push(`${s.event}_del`);
      assert.equal(await deliver(`${s.event}_del`, "customer.subscription.deleted", s.object), 200);
      held.release();
      assert.equal(await slow, 200);
      assert.deepEqual(await state(s.id), ["CANCELED", "CANCELED"]);
    });
  }

  check("created, updated, deleted and checkout at once, ten times: Stripe's state", async () => {
    for (let i = 0; i < 10; i++) {
      const final = ["canceled", "past_due", "active"][i % 3];
      const s = await seed({ org: "TRIAL", status: "TRIALING", stripeStatus: final });
      const events = [
        ["customer.subscription.created", s.object],
        [UPDATED, s.object],
        ["customer.subscription.deleted", s.object],
        ["checkout.session.completed", { customer: `cus_${s.id}`, subscription: s.sub, metadata: { organizationId: s.id } }],
      ].sort(() => Math.random() - 0.5);
      const answers = await Promise.all(events.map(([type, object], k) => {
        eventIds.push(`${s.event}_${k}`);
        return deliver(`${s.event}_${k}`, type, object);
      }));
      assert.deepEqual(answers, [200, 200, 200, 200]);
      const want = final.toUpperCase();
      assert.deepEqual(await state(s.id), [want, want], `round ${i}`);
    }
  });

  check("a switch to another subscription during a write isn't undone", async () => {
    const s = await seed();
    const newer = `${s.sub}_new`;
    stripe.subs.set(newer, { status: "active", created: 2000, current_period_end: 1_900_000_000 });
    let commit;
    const committed = new Promise((resolve) => (commit = resolve));
    // As another handler would: the row is switched, and not committed yet.
    let switched;
    const isSwitched = new Promise((resolve) => (switched = resolve));
    const other = prisma.$transaction(
      async (tx) => {
        await tx.subscription.update({ where: { organizationId: s.id }, data: { stripeSubscriptionId: newer } });
        switched();
        await committed;
      },
      { timeout: 30_000 }
    );
    await isSwitched;
    // Still reads the old one as stored, then waits for the row.
    const sent = deliver(s.event, UPDATED, s.object);
    await blockedOnLock();
    commit();
    await other;
    assert.equal(await sent, 200);
    const row = await prisma.subscription.findUnique({ where: { organizationId: s.id } });
    assert.equal(row.stripeSubscriptionId, newer);
  });

  check("two live subscriptions, events for both at once: the later one is kept", async () => {
    for (let i = 0; i < 10; i++) {
      const s = await seed();
      const newer = `${s.sub}_new`;
      stripe.subs.set(newer, { status: "active", created: 2000, current_period_end: 1_900_000_000 });
      const objects = [s.object, { ...s.object, id: newer }, { ...s.object, id: newer }];
      const answers = await Promise.all(objects.map((object, k) => {
        eventIds.push(`${s.event}_${k}`);
        return deliver(`${s.event}_${k}`, UPDATED, object);
      }));
      assert.deepEqual(answers, [200, 200, 200]);
      const row = await prisma.subscription.findUnique({ where: { organizationId: s.id } });
      assert.equal(row.stripeSubscriptionId, newer, `round ${i}`);
      const warned = await prisma.auditLog.count({ where: { organizationId: s.id, action: "billing.two_live_subscriptions" } });
      assert.ok(warned >= 1, "an operator is told");
    }
  });

  check("payment_failed for an invoice paid meanwhile leaves nobody blocked", async () => {
    const s = await seed();
    const invoice = `in_${s.id}`;
    stripe.invoices.set(invoice, { status: "open", subscription: s.sub, customer: `cus_${s.id}` });
    const first = stripe.hold(`GET /v1/invoices/${invoice}`);
    const sent = deliver(s.event, "invoice.payment_failed", { id: invoice, customer: `cus_${s.id}` });
    const held = await first.arrived;
    // Paid after the first look: the answer on its way still says open.
    stripe.invoices.get(invoice).status = "paid";
    held.release();
    assert.equal(await sent, 200);
    assert.deepEqual(await state(s.id), ["ACTIVE", "ACTIVE"]);
  });

  // CAL-071: the status condition is part of the write, so that Postgres checks it
  // again after waiting for a row that another transaction is changing.

  /** Writes a status in another transaction and leaves it uncommitted; `null` only locks the row. */
  async function uncommitted(orgId, status) {
    let commit;
    const committed = new Promise((resolve) => (commit = resolve));
    let written;
    const isWritten = new Promise((resolve) => (written = resolve));
    const done = prisma.$transaction(
      async (tx) => {
        if (status) await tx.organization.update({ where: { id: orgId }, data: { status } });
        else await tx.$queryRaw`SELECT 1 FROM "Organization" WHERE id = ${orgId} FOR UPDATE`;
        written();
        await committed;
      },
      { timeout: 30_000 }
    );
    await isWritten;
    return async () => {
      commit();
      await done;
    };
  }

  /** What arrives, how the organisation starts, and what it becomes when nothing interferes. */
  const arrivals = {
    "an active event": {
      from: { org: "PAST_DUE", status: "PAST_DUE" },
      unhindered: ["ACTIVE", "ACTIVE"],
      send: (s) => deliver(s.event, UPDATED, s.object),
    },
    "a cancellation": {
      from: { stripeStatus: "canceled" },
      unhindered: ["CANCELED", "CANCELED"],
      send: (s) => deliver(s.event, "customer.subscription.deleted", s.object),
    },
    "a failed payment": {
      from: { stripeStatus: "past_due" },
      unhindered: ["PAST_DUE", "PAST_DUE"],
      send: (s) => {
        stripe.invoices.set(`in_${s.id}`, { status: "open", subscription: s.sub, customer: `cus_${s.id}` });
        return deliver(s.event, "invoice.payment_failed", { id: `in_${s.id}`, customer: `cus_${s.id}` });
      },
    },
    "a sync by the overdue admin": {
      from: { org: "PAST_DUE", status: "PAST_DUE" },
      unhindered: ["ACTIVE", "ACTIVE"],
      send: async (s) => {
        const userId = `u_${s.id}`;
        await prisma.user.create({
          data: { id: userId, organizationId: s.id, role: "ADMIN", email: `${userId}@check.test`, password: "x" },
        });
        const token = jwt.sign(
          { userId, organizationId: s.id, role: "ADMIN", tokenVersion: 0 },
          tenantSecret,
          { expiresIn: 600 }
        );
        const res = await fetch(`http://127.0.0.1:${main.port}/api/billing/sync`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}` },
          signal: AbortSignal.timeout(WAIT_TIMEOUT_MS),
        });
        await res.arrayBuffer();
        return res.status;
      },
    },
  };

  const meanwhile = [
    ["an active event", null],
    ["an active event", "SUSPENDED"],
    ["a cancellation", null],
    ["a cancellation", "SUSPENDED"],
    ["a failed payment", null],
    ["a failed payment", "SUSPENDED"],
    ["a failed payment", "CANCELED"],
    ["a sync by the overdue admin", null],
    ["a sync by the overdue admin", "SUSPENDED"],
  ];
  for (const [what, saved] of meanwhile) {
    const { from, unhindered, send } = arrivals[what];
    // The control proves that the write waits for this row and would have changed it.
    const title = saved
      ? `${saved} saved while ${what} waits for the row: it stays ${saved}`
      : `control: ${what} waits for a locked row, then writes`;
    check(title, async () => {
      const s = await seed(from);
      const commit = await uncommitted(s.id, saved);
      const sent = send(s);
      try {
        await blockedOnLock();
      } finally {
        await commit();
      }
      assert.equal(await sent, 200);
      // The subscription row follows Stripe in every case.
      assert.deepEqual(await state(s.id), [saved ?? unhindered[0], unhindered[1]]);
    });
  }

  check("plan changes: one at a time per organisation, and free again after success and failure", async () => {
    const { withPlanLock } = require("../../services/billing-service/dist/lib/planLock.js");
    const [a, b] = [randomBytes(6).toString("hex"), randomBytes(6).toString("hex")];
    let finish;
    const held = new Promise((resolve) => (finish = resolve));
    let started;
    const running = new Promise((resolve) => (started = resolve));
    const first = withPlanLock(a, async () => {
      started();
      await held;
      return "first";
    });
    try {
      await running;
      assert.equal(await withPlanLock(a, async () => "second"), null);
      assert.equal(await withPlanLock(b, async () => "other"), "other");
      // At most two connections are held by one process.
      const third = await withPlanLock(b, () => withPlanLock("c", async () => "third"));
      assert.equal(third, null);
    } finally {
      finish();
    }
    assert.equal(await first, "first");
    await assert.rejects(withPlanLock(a, async () => Promise.reject(new Error("declined"))), /declined/);
    assert.equal(await withPlanLock(a, async () => "again"), "again");
    // The connection dies after the payment: still a success, and the lock is free.
    const paid = await withPlanLock(a, async () => {
      const [{ ended }] = await prisma.$queryRaw`
        SELECT count(pg_terminate_backend(pid))::int AS ended FROM pg_locks
        WHERE locktype = 'advisory' AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`;
      assert.equal(ended, 1);
      return "paid";
    });
    assert.equal(paid, "paid");
    assert.equal(await withPlanLock(a, async () => "after"), "after");
  });

  let failed = 0;
  try {
    for (const [name, fn] of cases) {
      stripe.reset();
      try {
        await fn();
        console.log(`  ok    ${name}`);
      } catch (err) {
        failed++;
        console.log(`  FAIL  ${name}\n${err.stack}\n${main.output.slice(-2000)}`);
      }
    }
  } finally {
    for (const s of servers) if (s.proc.exitCode === null && s.proc.signalCode === null) await kill(s);
    stripe.srv.closeAllConnections();
    stripe.srv.close();
    answers.closeAllConnections();
    answers.close();
    try {
      await prisma.stripeWebhookEvent.deleteMany({ where: { id: { in: eventIds } } });
      await prisma.auditLog.deleteMany({ where: { organizationId: { in: orgIds } } });
      await prisma.user.deleteMany({ where: { organizationId: { in: orgIds } } });
      await prisma.subscription.deleteMany({ where: { organizationId: { in: orgIds } } });
      await prisma.organization.deleteMany({ where: { id: { in: orgIds } } });
      if (ownPlan) await prisma.plan.delete({ where: { id: plan.id } });
    } finally {
      // No process.exit: the process must end by itself, or the parent kills it.
      await prisma.$disconnect();
    }
  }
  assert.equal(failed, 0, `${failed} of ${cases.length} cases failed`);
  console.log(`stripe-events check: ${cases.length} cases verified`);
}

if (ROLE === "server") server();
else if (ROLE === "child") await child();
else parent();

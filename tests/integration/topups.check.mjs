// CAL-091 real-database check: "charged once, credited once" rests on a row lock
// and one transaction, which the in-memory database can't show. The built billing
// service runs in its own processes against a migrated Postgres and a fake Stripe
// on loopback.
//
// Run after shared is built (with the generated client copied into shared/dist)
// and billing-service is built:
//
//   DATABASE_URL=postgresql://...@localhost:5432/... \
//     node tests/integration/topups.check.mjs
//
// The name does not match tests/**/*.test.ts, so `npm run test:all` skips it.
// It never skips: without a local DATABASE_URL it exits 1.
//
// Processes: this file runs itself as a child with a kill timer; the child holds
// the fake Stripe and the assertions, and starts billing servers (some of which it
// kills halfway through a top-up) and the report.

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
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
const ROLE = process.env.CAL091_CHECK_ROLE ?? "parent";

function refuse(reason) {
  console.error(`topups check: FAILED: ${reason}`);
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
    env: { ...process.env, CAL091_CHECK_ROLE: "child" },
    stdio: "inherit",
    timeout: CHILD_TIMEOUT_MS,
    killSignal: "SIGKILL",
  });
  if (child.error?.code === "ETIMEDOUT") refuse(`the process did not exit within ${CHILD_TIMEOUT_MS / 1000}s`);
  if (child.status !== 0) refuse(`exit status ${child.status ?? child.signal}`);
  console.log("topups check: PASSED");
}

/** The real Stripe library, pointed at the fake on loopback. */
function redirectStripe() {
  const load = Module._load;
  let patched;
  Module._load = function (request, ...rest) {
    const loaded = load.call(this, request, ...rest);
    if (request !== "stripe") return loaded;
    patched ??= class extends loaded {
      constructor(key, config) {
        super(key, { ...config, host: "127.0.0.1", port: Number(process.env.CAL091_STRIPE_PORT), protocol: "http" });
      }
    };
    return patched;
  };
}

function server() {
  assertLocalDatabase();
  // A server whose parent died or was killed must not live on.
  process.on("disconnect", () => process.exit(0));
  redirectStripe();
  const { createApp } = require("../../services/billing-service/dist/app.js");
  const listener = createApp().listen(0, "127.0.0.1", () => process.send({ port: listener.address().port }));
}

async function report() {
  assertLocalDatabase();
  redirectStripe();
  const { buildTopupReport } = require("../../services/billing-service/dist/scripts/topupReport.js");
  // A day and an hour ahead, so that today's unfinished attempts are listed.
  const lines = await buildTopupReport(Date.now() + 25 * 3_600_000);
  process.send({ lines }, () => process.exit(0));
}

// ── Fake Stripe ─────────────────────────────────────────────────────────────

function fakeStripe() {
  const state = { intents: [], requests: [], keyed: new Map(), running: new Set(), holds: [], mode: "ok" };

  state.server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const url = new URL(req.url, "http://stripe");
      const post = req.method === "POST";
      state.requests.push(`${req.method} ${url.pathname}`);
      const send = ([status, json]) => {
        if (res.destroyed) return;
        res.writeHead(status, { "content-type": "application/json", "request-id": "req_1", "stripe-should-retry": "false" });
        res.end(JSON.stringify(json));
      };
      const error = (status, type, code) => [status, { error: { type, code, message: "check" } }];
      const one = !post && state.intents.find((i) => url.pathname === `/v1/payment_intents/${i.id}`);
      if (one) return send([200, one]);
      if (url.pathname !== "/v1/payment_intents") return send(error(404, "invalid_request_error"));
      if (!post) {
        const customer = url.searchParams.get("customer");
        const data = state.intents.filter((i) => !customer || i.customer === customer);
        return send([200, { object: "list", data, has_more: false }]);
      }
      const key = req.headers["idempotency-key"];
      if (state.running.has(key)) return send(error(409, "invalid_request_error", "idempotency_key_in_use"));
      let answer = state.keyed.get(key);
      const fresh = !answer;
      if (!answer) {
        const params = new URLSearchParams(body);
        if (state.mode === "500-nothing") return send(error(500, "api_error"));
        const amount = Number(params.get("amount"));
        const intent = {
          id: `pi_${randomBytes(8).toString("hex")}`,
          object: "payment_intent",
          status: "succeeded",
          currency: "usd",
          customer: params.get("customer"),
          amount_received: amount,
          created: Math.floor(Date.now() / 1000),
          metadata: Object.fromEntries(
            ["organizationId", "kind", "topupId"].map((k) => [k, params.get(`metadata[${k}]`)])
          ),
        };
        state.intents.push(intent);
        answer = state.mode === "500-after" ? error(500, "api_error") : [200, intent];
        state.keyed.set(key, answer);
      }
      const hold = fresh ? state.holds.shift() : undefined;
      if (!hold) return send(answer);
      state.running.add(key);
      hold(() => {
        state.running.delete(key);
        send(answer);
      });
    });
  });

  /** Holds the answer to the next new payment. Resolves once Stripe has made it. */
  state.holdCreate = () => new Promise((arrive) => state.holds.push(arrive));
  return state;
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

async function child() {
  assertLocalDatabase();
  const billing = createRequire(require.resolve("../../services/billing-service/package.json"));
  const Stripe = billing("stripe");
  const jwt = billing("jsonwebtoken");
  const prisma = require("../../shared/dist/prisma/index.js").default;

  const run = randomBytes(5).toString("hex");
  const webhookSecret = `whsec_cal091_${run}`;
  const tenantSecret = `tenant_cal091_${randomBytes(24).toString("hex")}`;
  const signer = new Stripe("sk_test_cal091", { apiVersion: "2024-06-20" });
  const stripe = fakeStripe();
  await new Promise((resolve) => stripe.server.listen(0, "127.0.0.1", resolve));

  // Room for every request of a burst to wait on the lock at the same time.
  const databaseUrl = new URL(process.env.DATABASE_URL);
  databaseUrl.searchParams.set("connection_limit", "20");

  const processes = [];
  function start(role) {
    const proc = spawn(process.execPath, [SELF], {
      // Only what a server needs, so that nothing from the machine leaks in.
      env: {
        PATH: process.env.PATH,
        DATABASE_URL: databaseUrl.toString(),
        CAL091_CHECK_ROLE: role,
        CAL091_STRIPE_PORT: String(stripe.server.address().port),
        STRIPE_SECRET_KEY: "sk_test_cal091",
        STRIPE_WEBHOOK_SECRET: webhookSecret,
        SECRETS_BACKEND: "env",
        NODE_ENV: "test",
        NEXTAUTH_SECRET: tenantSecret,
      },
      stdio: ["ignore", "pipe", "pipe", "ipc"],
    });
    const s = { proc, output: "", message: null };
    proc.stdout.on("data", (c) => (s.output += c));
    proc.stderr.on("data", (c) => (s.output += c));
    proc.on("message", (m) => (s.message = m));
    processes.push(s);
    return s;
  }
  async function startServer() {
    const s = start("server");
    await until("a server", () => s.message);
    s.port = s.message.port;
    return s;
  }
  async function kill(s) {
    const gone = new Promise((resolve) => s.proc.once("exit", resolve));
    s.proc.kill("SIGKILL");
    await gone;
  }

  const main = await startServer();

  // ── Seeding and reading ──
  const orgIds = [];
  const eventIds = [];
  let n = 0;
  async function seed() {
    const id = `cal091${run}${++n}`;
    orgIds.push(id);
    await prisma.organization.create({ data: { id, name: id, status: "ACTIVE" } });
    await prisma.user.create({
      data: { id: `u_${id}`, organizationId: id, role: "ADMIN", email: `u_${id}@check.test`, password: "x" },
    });
    await prisma.tenantProvisioning.create({
      data: { organizationId: id, stripeCustomerId: `cus_${id}`, defaultPaymentMethodId: "pm_1" },
    });
    const token = jwt.sign({ userId: `u_${id}`, organizationId: id, role: "ADMIN", tokenVersion: 0 }, tenantSecret, {
      expiresIn: 600,
    });
    return { id, token, customer: `cus_${id}` };
  }

  async function topup(o, { key = randomUUID(), amountCents = 2500, firstTopUp, to = main } = {}) {
    try {
      const res = await fetch(`http://127.0.0.1:${to.port}/api/billing/credits/topup`, {
        method: "POST",
        headers: { authorization: `Bearer ${o.token}`, "content-type": "application/json" },
        body: JSON.stringify({ amountCents, key, firstTopUp }),
        signal: AbortSignal.timeout(WAIT_TIMEOUT_MS),
      });
      return { http: res.status, ...(await res.json()) };
    } catch {
      return { http: "no answer" };
    }
  }

  async function deliver(type, object, { id = `evt_${run}${eventIds.length}${randomBytes(3).toString("hex")}`, to = main } = {}) {
    eventIds.push(id);
    const payload = JSON.stringify({ id, object: "event", type, data: { object } });
    try {
      const res = await fetch(`http://127.0.0.1:${to.port}/api/billing/webhook`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "stripe-signature": signer.webhooks.generateTestHeaderString({ payload, secret: webhookSecret }),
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

  const made = (o) => stripe.intents.filter((i) => i.metadata.organizationId === o.id);
  async function money(o) {
    const where = { organizationId: o.id };
    const [ledger, rows, audits] = await Promise.all([
      prisma.creditLedger.findUnique({ where }),
      prisma.creditTransaction.findMany({ where, orderBy: { createdAt: "asc" } }),
      prisma.auditLog.count({ where: { ...where, action: "credits.topup" } }),
    ]);
    return {
      balance: ledger?.balanceCents ?? 0,
      lifetime: ledger?.lifetimeAddedCents ?? 0,
      kinds: rows.map((r) => r.kind),
      audits,
    };
  }
  const nothing = { balance: 0, lifetime: 0, kinds: ["TOPUP_PENDING"], audits: 0 };
  const once = { balance: 2500, lifetime: 2500, kinds: ["TOPUP"], audits: 1 };

  /** Holds a lock in another transaction until the returned function is called. */
  async function hold(statement) {
    let release;
    let locked;
    const isLocked = new Promise((resolve) => (locked = resolve));
    const released = new Promise((resolve) => (release = resolve));
    const done = prisma.$transaction(
      async (tx) => {
        await statement(tx);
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
  async function lockLedger(o) {
    await prisma.creditLedger.upsert({ where: { organizationId: o.id }, create: { organizationId: o.id }, update: {} });
    return hold((tx) => tx.$queryRaw`SELECT 1 FROM "CreditLedger" WHERE "organizationId" = ${o.id} FOR UPDATE`);
  }
  const lockAuditLog = () => hold((tx) => tx.$executeRaw`LOCK TABLE "AuditLog" IN EXCLUSIVE MODE`);
  const waiting = (count) =>
    until(`${count} waiting on a lock`, async () => {
      const [row] = await prisma.$queryRaw`
        SELECT count(*)::int AS waiting FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock'`;
      return row.waiting >= count;
    });
  const eight = (fn) => Array.from({ length: 8 }, (_, i) => fn(i));

  const cases = [];
  const check = (name, fn) => cases.push([name, fn]);

  // ── At once ──
  for (const queued of [false, true]) {
    const how = queued ? "queued on the ledger's lock" : "with no ledger yet";
    check(`eight at once with one key, ${how}: one charge, one credit`, async () => {
      const o = await seed();
      const key = randomUUID();
      const unlock = queued ? await lockLedger(o) : null;
      const sent = eight(() => topup(o, { key }));
      if (unlock) {
        await waiting(8);
        await unlock();
      }
      const answers = await Promise.all(sent);
      assert.ok(answers.every((a) => a.http === 200 || a.http === 202), JSON.stringify(answers));
      assert.ok(answers.some((a) => a.http === 200));
      assert.equal(made(o).length, 1);
      assert.deepEqual(await money(o), once);
    });

    check(`eight at once with different keys, ${how}: one charge, seven get that key back`, async () => {
      const o = await seed();
      const keys = eight(() => randomUUID());
      const unlock = queued ? await lockLedger(o) : null;
      const arrived = stripe.holdCreate();
      const answers = [];
      const sent = keys.map((key) => topup(o, { key }).then((a) => answers.push({ mine: key, ...a })));
      if (unlock) {
        await waiting(8);
        await unlock();
      }
      const release = await arrived;
      await until("seven answers", () => answers.length === 7);
      release();
      await Promise.all(sent);
      const winner = answers.find((a) => a.http === 200);
      assert.ok(winner, JSON.stringify(answers));
      for (const a of answers.filter((a) => a !== winner)) {
        assert.deepEqual([a.http, a.error, a.key], [409, "topup_unfinished", winner.mine], JSON.stringify(a));
      }
      assert.equal(made(o).length, 1);
      assert.deepEqual(await money(o), once);
    });
  }

  check("eight first top-ups at once, different keys: one charge", async () => {
    const o = await seed();
    const unlock = await lockLedger(o);
    const sent = eight(() => topup(o, { firstTopUp: true }));
    await waiting(8);
    await unlock();
    await Promise.all(sent);
    assert.equal(made(o).length, 1);
    assert.deepEqual(await money(o), once);
    const again = await topup(o, { firstTopUp: true });
    assert.deepEqual([again.http, again.alreadyApplied], [200, true]);
    assert.equal(made(o).length, 1);
  });

  // ── The webhook ──
  check("three events before the route's answer, together: one credit; then after it: nothing more", async () => {
    const o = await seed();
    const arrived = stripe.holdCreate();
    const request = topup(o);
    const release = await arrived;
    const [intent] = made(o);
    const unlock = await lockLedger(o);
    const events = [1, 2, 3].map(() => deliver("payment_intent.succeeded", intent));
    await waiting(3);
    await unlock();
    assert.deepEqual(await Promise.all(events), [200, 200, 200]);
    assert.deepEqual(await money(o), once);
    release();
    const answer = await request;
    assert.deepEqual([answer.http, answer.alreadyApplied], [200, undefined]);
    assert.equal(await deliver("payment_intent.succeeded", intent), 200);
    assert.deepEqual(await money(o), once);
  });

  check("the route and the event queued on the lock at the same moment: one credit", async () => {
    const o = await seed();
    const arrived = stripe.holdCreate();
    const request = topup(o);
    const release = await arrived;
    const unlock = await lockLedger(o);
    release();
    const event = deliver("payment_intent.succeeded", made(o)[0]);
    await waiting(2);
    await unlock();
    assert.equal(await event, 200);
    assert.equal((await request).http, 200);
    assert.deepEqual(await money(o), once);
  });

  check("late success after a decline and after expiry is credited once", async () => {
    for (const kind of ["TOPUP_DECLINED", "TOPUP_EXPIRED"]) {
      const o = await seed();
      stripe.mode = "500-after";
      assert.equal((await topup(o)).http, 202);
      await prisma.creditTransaction.updateMany({ where: { organizationId: o.id }, data: { kind } });
      const [intent] = made(o);
      await Promise.all([deliver("payment_intent.succeeded", intent), deliver("payment_intent.succeeded", intent)]);
      assert.equal(await deliver("payment_intent.succeeded", intent), 200);
      assert.deepEqual(await money(o), once);
    }
  });

  // ── The credit transaction fails ──
  /** Refuses one organisation's audit rows of one action while `fn` runs. */
  async function refusingAudit(o, action, fn) {
    const drop = async () => {
      await prisma.$executeRawUnsafe(`DROP TRIGGER IF EXISTS cal091_fail ON "AuditLog"`);
      await prisma.$executeRawUnsafe(`DROP FUNCTION IF EXISTS cal091_fail()`);
    };
    await prisma.$executeRawUnsafe(
      `CREATE OR REPLACE FUNCTION cal091_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'cal091 check'; END $$`
    );
    // Both values are made by this file.
    await prisma.$executeRawUnsafe(
      `CREATE TRIGGER cal091_fail BEFORE INSERT ON "AuditLog" FOR EACH ROW WHEN (NEW."organizationId" = '${o.id}' AND NEW.action = '${action}') EXECUTE FUNCTION cal091_fail()`
    );
    try {
      await fn();
    } finally {
      await drop();
    }
  }

  check("the credit can't be saved after the charge: nothing half written, then once by a retry", async () => {
    const o = await seed();
    const key = randomUUID();
    await refusingAudit(o, "credits.topup", async () => {
      assert.equal((await topup(o, { key })).http, 202);
      assert.deepEqual(await money(o), nothing);
    });
    assert.equal((await topup(o, { key })).http, 200);
    assert.deepEqual(await money(o), once);
    assert.equal(made(o).length, 1);
  });

  check("the last write of the transaction fails: the audit row before it is gone too, then once by the webhook", async () => {
    const o = await seed();
    stripe.mode = "500-after";
    assert.equal((await topup(o)).http, 202);
    // A closed organisation's credit writes a second audit row, the last write.
    await prisma.organization.update({ where: { id: o.id }, data: { gdprDeletedAt: new Date() } });
    const id = `evt_fail_${o.id}`;
    await refusingAudit(o, "GDPR_LATE_TOPUP", async () => {
      assert.equal(await deliver("payment_intent.succeeded", made(o)[0], { id }), 500);
      assert.deepEqual(await money(o), nothing);
    });
    assert.equal(await deliver("payment_intent.succeeded", made(o)[0], { id }), 200);
    assert.deepEqual(await money(o), once);
    assert.equal(await prisma.auditLog.count({ where: { organizationId: o.id, action: "GDPR_LATE_TOPUP" } }), 1);
  });

  // ── A process that dies ──
  check("killed after the charge, before Stripe's answer: the same key credits it, without a second charge", async () => {
    const o = await seed();
    const key = randomUUID();
    const doomed = await startServer();
    const arrived = stripe.holdCreate();
    const sent = topup(o, { key, to: doomed });
    const release = await arrived;
    await kill(doomed);
    release();
    assert.equal((await sent).http, "no answer");
    assert.deepEqual(await money(o), nothing);
    const posts = stripe.requests.filter((r) => r.startsWith("POST")).length;
    assert.equal((await topup(o, { key })).http, 200);
    assert.equal(stripe.requests.filter((r) => r.startsWith("POST")).length, posts);
    assert.equal(made(o).length, 1);
    assert.deepEqual(await money(o), once);
  });

  check("killed inside the credit transaction: nothing half written, then credited once", async () => {
    const o = await seed();
    const key = randomUUID();
    const doomed = await startServer();
    const unlock = await lockAuditLog();
    const sent = topup(o, { key, to: doomed });
    await waiting(1);
    await kill(doomed);
    await unlock();
    assert.equal((await sent).http, "no answer");
    assert.equal((await topup(o, { key })).http, 200);
    assert.equal(made(o).length, 1);
    assert.deepEqual(await money(o), once);
  });

  // ── Tenant isolation ──
  check("another organisation's key and attempt id reach nothing of the first one's", async () => {
    const a = await seed();
    const b = await seed();
    const key = randomUUID();
    stripe.mode = "500-nothing";
    assert.equal((await topup(a, { key })).http, 202);
    stripe.mode = "ok";

    const forged = {
      id: `pi_forged_${run}`,
      status: "succeeded",
      currency: "usd",
      amount_received: 2500,
      metadata: { organizationId: b.id, kind: "credits-topup", topupId: `topup:${a.id}:${key}` },
    };
    assert.equal(await deliver("payment_intent.succeeded", forged), 200);
    assert.equal(await deliver("payment_intent.payment_failed", { ...forged, status: "requires_payment_method" }), 200);
    assert.deepEqual(await money(a), nothing);
    assert.equal((await money(b)).balance, 0);

    const own = await topup(b, { key, amountCents: 5000 });
    assert.equal(own.http, 200);
    assert.equal(made(b)[0].customer, b.customer);
    assert.deepEqual(await money(a), nothing);
    assert.equal((await money(b)).balance, 5000);
  });

  check("failed refund and dispute: one audit row each, the balance unchanged", async () => {
    const o = await seed();
    assert.equal((await topup(o)).http, 200);
    const [intent] = made(o);
    const events = [
      ["refund.failed", "credits.topup.refund_failed", { id: "re_1", payment_intent: intent.id, amount: 1000 }],
      ["charge.dispute.created", "credits.topup.disputed", { id: "dp_1", payment_intent: intent.id, amount: 2500 }],
    ];
    for (const [type, action, object] of events) {
      const id = `evt_${action}_${o.id}`;
      assert.equal(await deliver(type, object, { id }), 200);
      assert.equal(await deliver(type, object, { id }), 200);
      assert.equal(await prisma.auditLog.count({ where: { organizationId: o.id, action } }), 1, action);
    }
    assert.deepEqual(await money(o), once);
  });

  const refund = (o, total, more) =>
    deliver("charge.refunded", { id: "ch_1", payment_intent: made(o)[0].id, amount_refunded: total, metadata: made(o)[0].metadata }, more);
  const refunded = (o) => prisma.creditTransaction.aggregate({ where: { organizationId: o.id, kind: "REFUND" }, _sum: { amountCents: true } });

  check("refunds of 1000 and 2500 in total, four events each, all at once: exactly 2500 off", async () => {
    const o = await seed();
    assert.equal((await topup(o)).http, 200);
    const release = await lockLedger(o);
    const all = eight((i) => refund(o, i % 2 ? 1000 : 2500));
    await waiting(2);
    await release();
    assert.deepEqual(await Promise.all(all), eight(() => 200));
    assert.equal((await refunded(o))._sum.amountCents, -2500);
    const after = await money(o);
    assert.equal(after.balance, 0);
    assert.equal(after.lifetime, 2500);
  });

  check("a refund and the late payment event at the same moment: credited once, refunded once", async () => {
    const o = await seed();
    stripe.mode = "500-after";
    assert.equal((await topup(o)).http, 202);
    const [intent] = made(o);
    const all = eight((i) => (i % 2 ? refund(o, 1000) : deliver("payment_intent.succeeded", intent)));
    assert.deepEqual(await Promise.all(all), eight(() => 200));
    const after = await money(o);
    assert.equal(after.balance, 1500);
    assert.equal(after.lifetime, 2500);
    assert.deepEqual(after.kinds.sort(), ["REFUND", "TOPUP"]);
  });

  check("a refund whose last write fails: nothing taken off, then once by the next delivery", async () => {
    const o = await seed();
    assert.equal((await topup(o)).http, 200);
    const id = `evt_refund_${o.id}`;
    await refusingAudit(o, "credits.topup.refunded", async () => assert.equal(await refund(o, 1000, { id }), 500));
    assert.deepEqual(await money(o), once);
    assert.equal(await refund(o, 1000, { id }), 200);
    assert.equal((await money(o)).balance, 1500);
  });

  // ── The report ──
  check("the report sends only GET requests and changes no money, attempt or audit row", async () => {
    const o = await seed();
    stripe.mode = "500-after";
    assert.equal((await topup(o)).http, 202);
    const where = { organizationId: { in: orgIds } };
    const snapshot = () =>
      Promise.all([
        prisma.creditLedger.findMany({ where, orderBy: { id: "asc" } }),
        prisma.creditTransaction.findMany({ where, orderBy: { id: "asc" } }),
        prisma.auditLog.findMany({ where, orderBy: { id: "asc" } }),
        prisma.stripeWebhookEvent.count(),
      ]);
    const before = await snapshot();
    const from = stripe.requests.length;
    const r = start("report");
    await until(`the report\n${r.output}`, () => r.message);
    const { lines } = r.message;
    assert.ok(lines.some((l) => l.startsWith("NOT CREDITED") && l.includes(made(o)[0].id)), lines.join("\n"));
    assert.ok(lines.some((l) => l.startsWith("UNFINISHED") && l.includes(o.id)), lines.join("\n"));
    const requests = stripe.requests.slice(from);
    assert.ok(requests.length > 0 && requests.every((q) => q.startsWith("GET ")), requests.join(", "));
    assert.deepEqual(await snapshot(), before);
  });

  let failed = 0;
  try {
    for (const [name, fn] of cases) {
      stripe.mode = "ok";
      stripe.holds.length = 0;
      try {
        await fn();
        console.log(`  ok    ${name}`);
      } catch (err) {
        failed++;
        console.log(`  FAIL  ${name}\n${err.stack}\n${main.output.slice(-2000)}`);
      }
    }
  } finally {
    for (const s of processes) s.proc.kill("SIGKILL");
    const where = { organizationId: { in: orgIds } };
    await prisma.stripeWebhookEvent.deleteMany({ where: { id: { in: eventIds } } });
    await prisma.auditLog.deleteMany({ where });
    await prisma.user.deleteMany({ where });
    await prisma.organization.deleteMany({ where: { id: { in: orgIds } } });
    await prisma.$disconnect();
    stripe.server.closeAllConnections();
    stripe.server.close();
  }
  console.log(`topups check: ${cases.length - failed}/${cases.length} cases passed`);
  if (failed) process.exitCode = 1;
}

const roles = { parent, child, server, report };
Promise.resolve(roles[ROLE]()).catch((err) => refuse(err.stack));

// CAL-081 real-process check: a kill, a stop, a second click or a rerun never
// phones a person twice and loses nobody. It starts the built `core` and `io`
// bundles against real Postgres and Redis and a fake Vapi that counts requests.
//
// Run by the `restart-safety` job in .github/workflows/ci.yml, after
// `prisma migrate deploy` and the full build (with the generated client copied
// to shared/dist/prisma/generated):
//
//   DATABASE_URL=postgresql://...@localhost:5432/<migrated db> \
//   REDIS_URL=redis://localhost:6379 \
//     node tests/integration/repeat-calls.check.mjs
//
// Each case gets a copy of that database (so the user needs CREATEDB) and one of
// Redis databases 1-4, which must be empty. It never skips. The name does not
// match tests/**/*.test.ts, so `npm run test:all` skips it. REPEAT_ONLY=<regex>
// runs some cases; REPEAT_ROOT=<dir> runs another build of the bundles.

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import http from "node:http";
import { fileURLToPath } from "node:url";


/** Billing's daily plan report asks Stripe at 05:40 UTC, whatever case is running then. It is refused too. */
const isPlanReport = (host) => {
  const now = new Date();
  return host === "api.stripe.com" && now.getUTCHours() === 5 && now.getUTCMinutes() >= 40 && now.getUTCMinutes() < 45;
};

const PREFIX = "repeat-calls check";
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const PARALLEL = 4;
const CASE_TIMEOUT_MS = 90_000;
const WAIT_MS = 30_000;

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const BUILD = process.env.REPEAT_ROOT ?? ROOT;
const PRELOAD = join(ROOT, "tests/fixtures/repeat-calls/preload.cjs");
const require = createRequire(import.meta.url);

function refuse(reason) {
  console.error(`${PREFIX}: FAILED: ${reason}`);
  process.exit(1);
}

function localUrl(name) {
  const raw = process.env[name];
  if (!raw) refuse(`${name} is not set`);
  let url;
  try {
    url = new URL(raw);
  } catch {
    refuse(`${name} is not a URL`);
  }
  // A `host` query parameter overrides the host in the authority part.
  if (!LOCAL_HOSTS.has(url.hostname) || url.searchParams.has("host")) {
    refuse(`${name} must point at localhost; this check writes and deletes data`);
  }
  return url;
}

const databaseUrl = localUrl("DATABASE_URL");
const redisUrl = localUrl("REDIS_URL");
const template = databaseUrl.pathname.slice(1);
if (!/^\w+$/.test(template)) refuse("DATABASE_URL must name a database");

const generated = join(ROOT, "shared/dist/prisma/generated");
if (!existsSync(generated)) refuse("shared/dist/prisma/generated is missing: build as the CI job does");
const { PrismaClient } = require(generated);
const { Redis } = require("ioredis");
const { Queue } = require("bullmq");
const jwt = require("jsonwebtoken");

const hex = () => randomBytes(24).toString("hex");
const SECRETS = {
  NEXTAUTH_SECRET: hex(),
  DNC_HASH_PEPPER: hex(),
  // As in production (CAL-069): a request between bundles without it is refused.
  INTERNAL_SERVICE_TOKEN: hex(),
  VAPI_PRIVATE_KEY: `fake-vapi-${hex()}`,
  VAPI_PHONE_NUMBER_ID: "fake-phone-number",
  VAPI_WEBHOOK_SECRET: hex(),
  STRIPE_SECRET_KEY: `sk_test_fake${hex()}`,
  STRIPE_WEBHOOK_SECRET: `whsec_fake${hex()}`,
};
/** Nothing is loaded from here: no .env file in the children's directory. */
const EMPTY_DIR = mkdtempSync(join(tmpdir(), "repeat-calls-"));

const urlFor = (base, path) => {
  const url = new URL(base);
  url.pathname = path;
  return url.toString();
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(what, probe, ms = WAIT_MS) {
  const end = Date.now() + ms;
  for (;;) {
    const value = await probe();
    if (value) return value;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(50);
  }
}

// =====================================================================
// Fake vendor and fake billing, in this process.
// =====================================================================

function listen(port, handler) {
  const server = http.createServer(handler);
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolve(server));
  });
}

async function fakeVendor(port) {
  const vendor = { requests: [], reads: [], held: [], holdIf: () => false, status: () => 201 };
  const answer = (entry) => {
    const code = vendor.status(entry);
    entry.res.writeHead(code, { "content-type": "application/json" });
    entry.res.end(JSON.stringify(code < 300 ? { id: `vc-${randomUUID()}` } : { message: "fake error" }));
  };
  vendor.server = await listen(port, (req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      res.setHeader("connection", "close");
      if (req.method === "GET") {
        vendor.reads.push(req.url);
        res.writeHead(200, { "content-type": "application/json" });
        return res.end(JSON.stringify({ status: "ended", endedReason: "customer-did-not-answer" }));
      }
      const call = JSON.parse(body || "{}");
      const entry = { number: call.customer?.number, name: call.name, res };
      vendor.requests.push(entry);
      if (vendor.holdIf(entry, vendor.requests.length)) vendor.held.push(entry);
      else answer(entry);
    });
  });
  /** Answers what is held, and holds nothing from now on. */
  vendor.release = () => {
    vendor.holdIf = () => false;
    vendor.held.splice(0).forEach(answer);
  };
  vendor.count = (number) => vendor.requests.filter((r) => r.number === number).length;
  vendor.tally = () => {
    const numbers = [...new Set(vendor.requests.map((r) => r.number))].sort();
    return numbers.map((n) => `${n.slice(-4)}x${vendor.count(n)}`).join(" ") || "none";
  };
  return vendor;
}

async function fakeBilling(port) {
  const billing = { asked: [], answer: () => 200 };
  billing.server = await listen(port, (req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const { orgId } = JSON.parse(body || "{}");
      billing.asked.push(orgId);
      const code = billing.answer(orgId);
      if (code === "cut") return res.socket.destroy();
      res.writeHead(code, { "content-type": "application/json", connection: "close" });
      res.end("{}");
    });
  });
  return billing;
}

// =====================================================================
// One case: its own database, Redis database, ports, vendor and processes.
// =====================================================================

async function makeContext(slot, index, admin) {
  const dbName = `repeat_calls_${process.pid}_${index}`;
  await admin.$executeRawUnsafe(`CREATE DATABASE ${dbName} TEMPLATE ${template}`);
  const dbUrl = urlFor(databaseUrl, `/${dbName}`);
  const db = new PrismaClient({ datasources: { db: { url: dbUrl } } });
  const redisDbUrl = urlFor(redisUrl, `/${slot + 1}`);
  const redis = new Redis(redisDbUrl, { maxRetriesPerRequest: null });
  const base = 21_100 + slot * 10;
  const ports = { core: base, io: base + 1, vendor: base + 2, billing: base + 3 };
  const vendor = await fakeVendor(ports.vendor);
  const billing = await fakeBilling(ports.billing);
  const procs = [];
  const queues = new Map();
  const cleanups = [];
  let numbers = 0;

  const ctx = { db, dbUrl, redis, vendor, billing, ports };

  ctx.queue = (name) => {
    if (!queues.has(name)) queues.set(name, new Queue(name, { connection: redis }));
    return queues.get(name);
  };

  /** Starts a built bundle. `env` is how a case asks for a hold, a window or lost locks. */
  ctx.start = async (bundle, env = {}) => {
    // A second process of a bundle says its own port.
    const port = Number(env.PORT ?? ports[bundle]);
    const io = `http://127.0.0.1:${ports.io}`;
    const nowhere = "http://127.0.0.1:1";
    const child = spawn(process.execPath, ["--require", PRELOAD, join(BUILD, `bundles/${bundle}/dist/index.js`)], {
      cwd: EMPTY_DIR,
      stdio: ["ignore", "pipe", "pipe", "ipc"],
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        NODE_ENV: "production",
        LOG_LEVEL: "info",
        SECRETS_BACKEND: "env",
        ...SECRETS,
        DATABASE_URL: dbUrl,
        REDIS_URL: redisDbUrl,
        PORT: String(ports[bundle]),
        WORKER_CONCURRENCY: "2",
        CALLING_SERVICE_URL: io,
        BILLING_SERVICE_URL: `http://127.0.0.1:${ports.billing}`,
        LEAD_SERVICE_URL: `http://127.0.0.1:${ports.core}`,
        NOTIFICATION_SERVICE_URL: io,
        CAMPAIGN_SERVICE_URL: nowhere,
        CRM_SERVICE_URL: nowhere,
        ANALYTICS_SERVICE_URL: nowhere,
        REPEAT_VENDOR_PORT: String(ports.vendor),
        ...env,
      },
    });
    const proc = { bundle, child, log: "", held: null, refused: [], sweeps: 0 };
    const keep = (data) => (proc.log = (proc.log + data).slice(-20_000));
    child.stdout.on("data", keep);
    child.stderr.on("data", keep);
    child.on("message", (m) => {
      if (m.held) proc.held = m.held;
      if (m.refused && !isPlanReport(m.refused)) proc.refused.push(m.refused);
      if (m.sweep) proc.sweeps++;
    });
    proc.exited = new Promise((resolve) => child.once("exit", (code, signal) => resolve({ code, signal })));
    procs.push(proc);

    const alive = () => {
      if (child.exitCode !== null) throw new Error(`${bundle} exited ${child.exitCode} at boot`);
    };
    await waitFor(`${bundle} to listen`, async () => {
      alive();
      return fetch(`http://127.0.0.1:${port}/health`).then((r) => r.ok, () => false);
    });
    // Its workers start after the server; wait for the last of them.
    const ready = bundle === "core" ? "crm-service tenant-webhook worker booted" : "automation workers booted";
    await waitFor(`${bundle} workers`, () => (alive(), proc.log.includes(ready)));

    proc.kill = async () => {
      child.kill("SIGKILL");
      await proc.exited;
    };
    proc.reached = () => waitFor(`${bundle} to reach ${env.REPEAT_HOLD}`, () => proc.held);
    proc.release = () => child.send("release");
    proc.sweptAgain = (n = 3) => {
      const from = proc.sweeps;
      return waitFor(`${n} sweeps`, () => proc.sweeps >= from + n);
    };
    /** SIGTERM; how it ended and how long it took. */
    proc.terminate = async () => {
      const at = Date.now();
      child.kill("SIGTERM");
      const timer = setTimeout(() => child.kill("SIGKILL"), 30_000);
      const end = await proc.exited;
      clearTimeout(timer);
      return { ...end, ms: Date.now() - at };
    };
    return proc;
  };

  ctx.both = async (coreEnv = {}, ioEnv = {}) => ({
    io: await ctx.start("io", ioEnv),
    core: await ctx.start("core", coreEnv),
  });

  // ---- data -----------------------------------------------------------

  ctx.seed = async ({ leads = 4, status = "ACTIVE", limit = 1000, campaign = {}, lead = {} } = {}) => {
    const id = randomUUID().slice(0, 8);
    const plan =
      (await db.plan.findFirst({ where: { name: `limit-${limit}` } })) ??
      (await db.plan.create({
        data: {
          tier: ["FREE", "STARTER", "PRO", "ENTERPRISE"][await db.plan.count()],
          name: `limit-${limit}`,
          stripePriceId: `price_${id}`,
          monthlyCallQuota: limit,
          monthlyLeadQuota: 1000,
          seatLimit: 5,
          priceCents: 0,
        },
      }));
    const org = await db.organization.create({
      data: {
        name: `Org ${id}`,
        status,
        sandboxMode: false,
        aiCallerCompany: "Acme",
        aiSystemPrompt: "Say hello.",
        aiCallerPhone: "+12025550000",
        subscription: { create: { planId: plan.id, status: "ACTIVE" } },
        vapiNumber: {
          create: {
            vapiPhoneNumberId: `pn-${id}`,
            e164: "+12025550000",
            status: "ACTIVE",
            monthlyCostCents: 0,
            provisionedAt: new Date(),
          },
        },
      },
    });
    const user = await db.user.create({
      data: { email: `${id}@example.test`, password: "x", role: "ADMIN", organizationId: org.id, emailVerified: true },
    });
    const token = jwt.sign(
      { userId: user.id, organizationId: org.id, role: "ADMIN", email: user.email, tokenVersion: 0 },
      SECRETS.NEXTAUTH_SECRET,
      { expiresIn: "1h" },
    );
    const c = await db.campaign.create({ data: { name: `Campaign ${id}`, organizationId: org.id, ...campaign } });
    const rows = [];
    for (let i = 0; i < leads; i++) {
      rows.push(
        await db.lead.create({
          data: {
            organizationId: org.id,
            campaignId: c.id,
            businessName: `Business ${i + 1}`,
            phone: `+120255501${String(++numbers).padStart(2, "0")}`,
            consentGiven: true,
            score: 100 - i, // dialled in this order
            ...lead,
          },
        }),
      );
    }
    return { orgId: org.id, token, campaignId: c.id, leads: rows, phones: rows.map((l) => l.phone) };
  };

  ctx.api = async (tenant, method, path, body, ms = WAIT_MS) => {
    const res = await fetch(`http://127.0.0.1:${ports.core}${path}`, {
      method,
      headers: { authorization: `Bearer ${tenant.token}`, "content-type": "application/json" },
      ...(body && { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(ms),
    });
    return { status: res.status, body: await res.json().catch(() => null) };
  };
  ctx.startCampaign = async (t) => {
    const res = await ctx.api(t, "POST", `/api/campaigns/${t.campaignId}/call`);
    assert.equal(res.status, 200, `start: ${res.status} ${JSON.stringify(res.body)}`);
    return res.body;
  };

  ctx.campaign = (t) => db.campaign.findUnique({ where: { id: t.campaignId } });
  ctx.hasStatus = (t, status, ms) =>
    waitFor(`campaign ${status}`, async () => (await ctx.campaign(t)).status === status, ms);
  ctx.leads = async (t) => {
    const rows = await db.lead.findMany({ where: { id: { in: t.leads.map((l) => l.id) } } });
    return t.leads.map((l) => rows.find((r) => r.id === l.id));
  };
  ctx.statuses = async (t) => (await ctx.leads(t)).map((l) => l.status);
  ctx.attempts = (t) =>
    db.contactAttempt.findMany({ where: { organizationId: t.orgId }, orderBy: { claimedAt: "asc" } });
  ctx.used = async (t) => {
    const rows = await db.usageRecord.findMany({ where: { organizationId: t.orgId } });
    return rows.reduce((n, r) => n + r.callsMade, 0);
  };

  /** A claim older than the sweep allows, as two minutes later. */
  ctx.ageClaim = (attemptId) =>
    db.$executeRaw`UPDATE "ContactAttempt" SET "claimedAt" = "claimedAt" - interval '3 minutes'
                   WHERE "id" = ${attemptId} AND "state" = 'CLAIMED'`;
  ctx.ageCampaign = (t) =>
    db.$executeRaw`UPDATE "Campaign" SET "updatedAt" = "updatedAt" - interval '2 minutes' WHERE "id" = ${t.campaignId}`;

  /** Holds row locks until the returned function is called. */
  ctx.lockRows = async (table, id) => {
    assert.match(table, /^[A-Za-z]+$/);
    let unlock;
    const held = new Promise((r) => (unlock = r));
    let locked;
    const isLocked = new Promise((r) => (locked = r));
    const done = db.$transaction(
      async (tx) => {
        await tx.$queryRawUnsafe(`SELECT 1 FROM "${table}" WHERE "id" = $1 FOR UPDATE`, id);
        locked();
        await held;
      },
      { timeout: 60_000 },
    );
    done.catch(() => {});
    await isLocked;
    const release = async () => {
      unlock();
      await done;
    };
    cleanups.push(release);
    return release;
  };
  const waiting = () => db.$queryRaw`SELECT pid FROM pg_stat_activity
    WHERE datname = current_database() AND wait_event_type = 'Lock'`;
  ctx.someoneWaits = () => waitFor("a query to wait on the lock", async () => (await waiting()).length > 0, 4_000);
  /** A killed process's waiting query must not run once the lock goes. */
  ctx.endWaiting = async () => {
    for (const { pid } of await waiting()) await db.$queryRaw`SELECT pg_terminate_backend(${pid}::int)::text`;
  };

  /**
   * After any case: at most one request a number, no claim left open, one unit
   * for each accepted or unknown attempt, and no lead FAILED.
   */
  ctx.check = async (t, { requests, statuses, unknown = 0 } = {}) => {
    const attempts = await ctx.attempts(t);
    const per = t.phones.map((p) => vendor.count(p));
    if (requests) assert.deepEqual(per, requests, "vendor requests for each number");
    else assert.ok(per.every((n) => n <= 1), `vendor requests for each number: ${per}`);
    assert.equal(attempts.filter((a) => a.state === "CLAIMED").length, 0, "claims left open");
    assert.equal(attempts.filter((a) => a.state === "UNKNOWN").length, unknown, "unknown attempts");
    const counted = attempts.filter((a) => a.state === "ACCEPTED" || a.state === "UNKNOWN");
    assert.equal(await ctx.used(t), counted.length, "usage and accepted plus unknown attempts");
    assert.equal(attempts.reduce((n, a) => n + a.units, 0), counted.length, "units on the attempts");
    const got = await ctx.statuses(t);
    if (statuses) assert.deepEqual(got, statuses, "lead statuses");
    assert.ok(!got.includes("FAILED"), `a lead is FAILED: ${got}`);
  };

  ctx.outsideHosts = () => procs.flatMap((p) => p.refused);
  ctx.logs = () => procs.map((p) => `---- ${p.bundle} ----\n${p.log.slice(-3_000)}`).join("\n");

  ctx.close = async () => {
    for (const p of procs) if (p.child.exitCode === null && p.child.signalCode === null) p.child.kill("SIGKILL");
    await Promise.all(procs.map((p) => p.exited));
    vendor.server.closeAllConnections();
    billing.server.closeAllConnections();
    await Promise.all([new Promise((r) => vendor.server.close(r)), new Promise((r) => billing.server.close(r))]);
    await Promise.all(cleanups.map((c) => c().catch(() => {})));
    await Promise.all([...queues.values()].map((q) => q.close()));
    await redis.flushdb();
    redis.disconnect();
    await db.$disconnect();
    await admin.$executeRawUnsafe(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
  };
  return ctx;
}

// =====================================================================
// 1. SIGKILL at each point (criteria 1, 2, 5, 9, 10)
// =====================================================================

const cases = [];
const test = (name, run) => cases.push({ name, run });
/** A real bug: reported, and the check still passes. Fails the check once fixed. */
test.knownFailure = (name, run) => cases.push({ name, run, known: true });
const CALLED = ["CALLED", "CALLED", "CALLED", "CALLED"];
const SECOND_UNKNOWN = ["CALLED", "CALL_UNKNOWN", "CALLED", "CALLED"];
const ONCE = [1, 1, 1, 1];

/** After the restart: finished, then a second start and a follow-up run dial nobody. */
async function finishAndClickAgain(ctx, t, expected) {
  await ctx.hasStatus(t, "COMPLETED");
  await ctx.check(t, expected);
  const before = ctx.vendor.requests.length;
  await ctx.startCampaign(t);
  const followups = await ctx.api(t, "POST", `/api/campaigns/${t.campaignId}/followups`);
  assert.equal(followups.status, 200);
  await ctx.hasStatus(t, "COMPLETED");
  assert.equal(ctx.vendor.requests.length, before, "a second start dialled again");
}

/** `core` is killed where its preload holds it, then started again. */
function killCoreAt(name, hold) {
  test(`SIGKILL core ${name}`, async (ctx) => {
    const t = await ctx.seed();
    const { core } = await ctx.both({ REPEAT_HOLD: hold });
    await ctx.startCampaign(t);
    await core.reached();
    await core.kill();
    await ctx.start("core");
    await finishAndClickAgain(ctx, t, { requests: ONCE, statuses: CALLED });
  });
}

killCoreAt("before the claim", "before-call:1");

test("SIGKILL core after the claim, before the vendor request", async (ctx) => {
  const t = await ctx.seed();
  const { core, io } = await ctx.both({}, { REPEAT_HOLD: "before-vendor:2" });
  await ctx.startCampaign(t);
  await io.reached();
  assert.equal(ctx.vendor.count(t.phones[1]), 0);
  await core.kill();
  io.release();
  await ctx.start("core");
  await finishAndClickAgain(ctx, t, { requests: ONCE, statuses: CALLED });
});

test("SIGKILL core while the vendor holds the request", async (ctx) => {
  const t = await ctx.seed();
  ctx.vendor.holdIf = (_e, n) => n === 2;
  const { core } = await ctx.both();
  await ctx.startCampaign(t);
  await waitFor("the held request", () => ctx.vendor.held.length === 1);
  await core.kill();
  await ctx.start("core");
  // The restarted run goes on past the lead that `io` still holds.
  await ctx.hasStatus(t, "COMPLETED");
  ctx.vendor.release();
  await waitFor("the held call to be recorded", async () => (await ctx.statuses(t))[1] === "CALLED");
  await finishAndClickAgain(ctx, t, { requests: ONCE, statuses: CALLED });
});

killCoreAt("after the answer, before it acts on it", "after-call:2");
killCoreAt("between leads", "before-call:3");

test("SIGKILL io before the claim commits", async (ctx) => {
  const t = await ctx.seed();
  const { io } = await ctx.both();
  const unlock = await ctx.lockRows("Lead", t.leads[1].id);
  await ctx.startCampaign(t);
  await ctx.someoneWaits();
  await io.kill();
  await ctx.endWaiting();
  await unlock();
  assert.equal((await ctx.attempts(t)).length, 1, "a claim was written for the second lead");
  await ctx.start("io");
  await finishAndClickAgain(ctx, t, { requests: ONCE, statuses: CALLED });
});

/** `io` died with a claim open: it becomes unknown once old enough. */
async function expireOpenClaim(ctx, t, index) {
  const open = (await ctx.attempts(t)).filter((a) => a.state === "CLAIMED");
  assert.equal(open.length, 1, "one claim open");
  assert.equal(open[0].leadId, t.leads[index].id);
  await ctx.ageClaim(open[0].id);
  await waitFor("the claim to be unknown", async () => (await ctx.statuses(t))[index] === "CALL_UNKNOWN");
}

test("SIGKILL io after the claim, before the vendor request (a missed call, never a second)", async (ctx) => {
  const t = await ctx.seed();
  const { io } = await ctx.both({}, { REPEAT_HOLD: "before-vendor:2" });
  await ctx.startCampaign(t);
  await io.reached();
  await io.kill();
  await ctx.start("io");
  await ctx.hasStatus(t, "COMPLETED");
  await expireOpenClaim(ctx, t, 1);
  await finishAndClickAgain(ctx, t, { requests: [1, 0, 1, 1], statuses: SECOND_UNKNOWN, unknown: 1 });
});

test("SIGKILL io while the vendor holds the request, then re-arm", async (ctx) => {
  const t = await ctx.seed();
  ctx.vendor.holdIf = (_e, n) => n === 2;
  const { io } = await ctx.both();
  await ctx.startCampaign(t);
  await waitFor("the held request", () => ctx.vendor.held.length === 1);
  await io.kill();
  ctx.vendor.release();
  await ctx.start("io");
  await ctx.hasStatus(t, "COMPLETED");
  await expireOpenClaim(ctx, t, 1);
  await finishAndClickAgain(ctx, t, { requests: ONCE, statuses: SECOND_UNKNOWN, unknown: 1 });

  const view = await ctx.api(t, "GET", `/api/campaigns/${t.campaignId}`);
  const shown = view.body.leads.filter((l) => l.unknownSince);
  assert.deepEqual(shown.map((l) => l.id), [t.leads[1].id], "the tenant sees which lead is unknown");

  const rearm = await ctx.api(t, "PATCH", `/api/leads/${t.leads[1].id}/schedule-followup`, {
    type: "PENDING_FOLLOWUP",
    scheduledAt: new Date(Date.now() - 1_000).toISOString(),
  });
  assert.equal(rearm.status, 200);
  const run = await ctx.api(t, "POST", `/api/campaigns/${t.campaignId}/followups`);
  assert.equal(run.body.processed, 1);
  assert.deepEqual(t.phones.map((p) => ctx.vendor.count(p)), [1, 2, 1, 1], "re-armed lead called once more");
  assert.equal(await ctx.used(t), 5);
});

test("SIGKILL io after the vendor's answer, before it is recorded", async (ctx) => {
  const t = await ctx.seed();
  ctx.vendor.holdIf = (_e, n) => n === 2;
  const { io } = await ctx.both();
  await ctx.startCampaign(t);
  await waitFor("the held request", () => ctx.vendor.held.length === 1);
  const attempt = (await ctx.attempts(t)).find((a) => a.leadId === t.leads[1].id);
  const unlock = await ctx.lockRows("ContactAttempt", attempt.id);
  ctx.vendor.release();
  await ctx.someoneWaits();
  await io.kill();
  await ctx.endWaiting();
  await unlock();
  await ctx.start("io");
  await ctx.hasStatus(t, "COMPLETED");
  await expireOpenClaim(ctx, t, 1);
  await finishAndClickAgain(ctx, t, { requests: ONCE, statuses: SECOND_UNKNOWN, unknown: 1 });
});

test("SIGKILL io between leads: nobody is FAILED, all are called when it returns", async (ctx) => {
  const t = await ctx.seed();
  const { core, io } = await ctx.both({ REPEAT_HOLD: "before-call:3" });
  await ctx.startCampaign(t);
  await core.reached();
  await io.kill();
  core.release();
  // Refused connections: the run hands its job back and waits.
  await waitFor("the job to be handed back", async () => (await ctx.queue("campaign-calls").getDelayedCount()) >= 1);
  assert.deepEqual(await ctx.statuses(t), ["CALLED", "CALLED", "NEW", "NEW"]);
  await ctx.start("io");
  await finishAndClickAgain(ctx, t, { requests: ONCE, statuses: CALLED });
});

// =====================================================================
// 2. Second clicks and second copies (criteria 3, 4, 8)
// =====================================================================

test("two starts at once", async (ctx) => {
  const t = await ctx.seed();
  await ctx.both();
  const path = `/api/campaigns/${t.campaignId}/call`;
  const answers = await Promise.all([ctx.api(t, "POST", path), ctx.api(t, "POST", path), ctx.api(t, "POST", path)]);
  assert.deepEqual(answers.map((a) => a.status).sort(), [200, 400, 400]);
  await ctx.hasStatus(t, "COMPLETED");
  await ctx.check(t, { requests: ONCE, statuses: CALLED });
});

test("a stalled job picked up while the first copy still runs", async (ctx) => {
  const t = await ctx.seed();
  ctx.vendor.holdIf = () => true;
  const { core } = await ctx.both({ REPEAT_LOSE_LOCKS: "1" });
  await ctx.startCampaign(t);
  // The second copy passes the lead the first one holds, and dials the next.
  await waitFor("the second copy to dial", () => ctx.vendor.held.length === 2);
  assert.notEqual(ctx.vendor.held[0].number, ctx.vendor.held[1].number);
  ctx.vendor.release();
  await ctx.hasStatus(t, "COMPLETED");
  await waitFor("every lead to be recorded", async () => (await ctx.statuses(t)).every((s) => s === "CALLED"));
  await core.sweptAgain(2);
  await ctx.check(t, { requests: ONCE, statuses: CALLED });
});

test("cancel, then start, while the first run is in a call", async (ctx) => {
  const t = await ctx.seed();
  ctx.vendor.holdIf = (_e, n) => n === 1;
  await ctx.both();
  const first = await ctx.startCampaign(t);
  await waitFor("the held request", () => ctx.vendor.held.length === 1);
  assert.equal((await ctx.api(t, "POST", `/api/campaigns/${t.campaignId}/cancel`)).status, 200);
  const second = await ctx.startCampaign(t);
  assert.notEqual(second.jobId, first.jobId);
  await ctx.hasStatus(t, "COMPLETED");
  ctx.vendor.release();
  await waitFor("both runs to end", async () => (await ctx.queue("campaign-calls").getActiveCount()) === 0);
  await ctx.check(t, { requests: ONCE, statuses: CALLED });
});

const DUE_FOLLOWUP = { status: "PENDING_FOLLOWUP", followUpAt: new Date(Date.now() - 60_000), callAttempts: 0 };

test("two follow-up requests at once", async (ctx) => {
  const t = await ctx.seed({ leads: 3, campaign: { status: "COMPLETED" }, lead: DUE_FOLLOWUP });
  await ctx.both();
  const path = `/api/campaigns/${t.campaignId}/followups`;
  const answers = await Promise.all([ctx.api(t, "POST", path), ctx.api(t, "POST", path)]);
  assert.deepEqual(answers.map((a) => a.status), [200, 200]);
  assert.equal(answers[0].body.processed + answers[1].body.processed, 3);
  await ctx.check(t, { requests: [1, 1, 1] });
});

test("a follow-up run killed part-way, then clicked again", async (ctx) => {
  const t = await ctx.seed({ leads: 3, campaign: { status: "COMPLETED" }, lead: DUE_FOLLOWUP });
  ctx.vendor.holdIf = (_e, n) => n === 2;
  const { core } = await ctx.both();
  const path = `/api/campaigns/${t.campaignId}/followups`;
  const lost = ctx.api(t, "POST", path).then(() => "answered", () => "lost");
  await waitFor("the held request", () => ctx.vendor.held.length === 1);
  const due = await ctx.statuses(t);
  assert.equal(due[1], "CALLING", "a claimed lead has left the due list");
  await core.kill();
  assert.equal(await lost, "lost");
  await ctx.start("core");
  const again = await ctx.api(t, "POST", path);
  assert.equal(again.status, 200);
  ctx.vendor.release();
  await waitFor("the held call to be recorded", async () => (await ctx.statuses(t))[1] !== "CALLING");
  await ctx.check(t, { requests: [1, 1, 1] });
});

test("two leads with one number give one call", async (ctx) => {
  const t = await ctx.seed({ leads: 3 });
  await ctx.db.lead.update({ where: { id: t.leads[1].id }, data: { phone: t.phones[0] } });
  await ctx.both();
  await ctx.startCampaign(t);
  await ctx.hasStatus(t, "COMPLETED");
  assert.equal(ctx.vendor.count(t.phones[0]), 1);
  assert.equal(ctx.vendor.requests.length, 2);
  assert.deepEqual(await ctx.statuses(t), ["CALLED", "SKIPPED_DUPLICATE", "CALLED"]);
  assert.equal(await ctx.used(t), 2);
});

// The unit tests' fake database has no locks. Without the campaign lock all of
// these pass the duplicate check together.
test("twenty leads with one number, asked for at the same moment, give one call", async (ctx) => {
  const t = await ctx.seed({ leads: 20, campaign: { status: "COMPLETED" } });
  await ctx.db.lead.updateMany({ where: { campaignId: t.campaignId }, data: { phone: t.phones[0] } });
  await ctx.both();
  const ask = (lead) =>
    fetch(`http://127.0.0.1:${ctx.ports.io}/internal/call`, {
      method: "POST",
      headers: { "x-internal-token": SECRETS.INTERNAL_SERVICE_TOKEN, "content-type": "application/json" },
      body: JSON.stringify({ leadId: lead.id, organizationId: t.orgId, attempt: 0, aiCallerCompany: "Acme", aiSystemPrompt: "Be helpful." }),
    }).then((r) => r.status);
  const answers = await Promise.all(t.leads.map(ask));
  // 503: the database was too busy to claim it. Asked again, it must be refused too (CAL-298).
  for (const [i, status] of answers.entries()) if (status === 503) answers[i] = await ask(t.leads[i]);
  assert.deepEqual(answers.sort(), [200, ...Array(19).fill(409)]);
  assert.equal(ctx.vendor.requests.length, 1);
  assert.equal(await ctx.used(t), 1);
});

test("a trial organisation gets 25 calls in its whole life, however many are asked for at once", async (ctx) => {
  const t = await ctx.seed({ leads: 30, campaign: { status: "COMPLETED" } });
  await ctx.db.organization.update({ where: { id: t.orgId }, data: { status: "TRIAL" } });
  // Five of them in an earlier month (CAL-076).
  await ctx.db.usageRecord.create({
    data: { organizationId: t.orgId, periodStart: new Date(2025, 0, 1), periodEnd: new Date(2025, 1, 1), callsMade: 5 },
  });
  await ctx.both();
  await Promise.all(
    t.leads.map((lead) =>
      fetch(`http://127.0.0.1:${ctx.ports.io}/internal/call`, {
        method: "POST",
        headers: { "x-internal-token": SECRETS.INTERNAL_SERVICE_TOKEN, "content-type": "application/json" },
        body: JSON.stringify({ leadId: lead.id, organizationId: t.orgId, attempt: 0, aiCallerCompany: "Acme", aiSystemPrompt: "Be helpful." }),
      }),
    ),
  );
  assert.equal(ctx.vendor.requests.length, 20);
  // The five of earlier are in it.
  assert.equal(await ctx.used(t), 25);
});

test("a trial organisation gets 50 leads in its whole life, however many searches store at once", async (ctx) => {
  const t = await ctx.seed({ leads: 1 });
  await ctx.db.organization.update({ where: { id: t.orgId }, data: { status: "TRIAL" } });
  await ctx.db.usageRecord.create({
    data: { organizationId: t.orgId, periodStart: new Date(2025, 0, 1), periodEnd: new Date(2025, 1, 1), leadsScraped: 40 },
  });
  const take = `const { takeTrialLead } = require(${JSON.stringify(join(BUILD, "shared/dist/quota/index.js"))});
    const each = Array.from({ length: 15 }, () => takeTrialLead(process.env.ORG));
    Promise.all(each).then((r) => { console.log("TAKEN " + r.filter(Boolean).length); process.exit(0); });`;
  // Three processes, as three searches at once. They must not block each other either.
  const runs = await Promise.all(
    [1, 2, 3].map(
      () =>
        new Promise((resolve) => {
          const child = spawn(process.execPath, ["-e", take], {
            cwd: EMPTY_DIR,
            env: { PATH: process.env.PATH, DATABASE_URL: ctx.dbUrl, ORG: t.orgId, NODE_ENV: "production" },
          });
          let out = "";
          for (const stream of [child.stdout, child.stderr]) stream.on("data", (d) => (out += d));
          child.on("close", () => out.includes("TAKEN") || console.error(out.slice(-600)));
          child.on("close", () => resolve(Number(/TAKEN (\d+)/.exec(out)?.[1] ?? NaN)));
        }),
    ),
  );
  assert.equal(runs.reduce((sum, taken) => sum + taken, 0), 10);
  const { _sum } = await ctx.db.usageRecord.aggregate({ where: { organizationId: t.orgId }, _sum: { leadsScraped: true } });
  assert.equal(_sum.leadsScraped, 50);
});

test("a follow-up run starts the calls and doesn't wait for or invent results", async (ctx) => {
  const t = await ctx.seed({ leads: 3, campaign: { status: "COMPLETED" }, lead: DUE_FOLLOWUP });
  await ctx.both();
  const res = await ctx.api(t, "POST", `/api/campaigns/${t.campaignId}/followups`, undefined, 10_000);
  assert.equal(res.body.processed, 3);
  assert.equal(res.body.running, false);
  await ctx.check(t, { requests: [1, 1, 1], statuses: ["CALLED", "CALLED", "CALLED"] });
});

// =====================================================================
// 3. SIGTERM (criterion 11)
// =====================================================================

function assertCleanExit(end, who) {
  assert.equal(end.signal, null, `${who} was killed by ${end.signal}`);
  assert.equal(end.code, 0, `${who} exit status`);
  assert.ok(end.ms < 25_000, `${who} took ${end.ms} ms to exit`);
}

const stallsOf = async (ctx, jobId) => Number((await ctx.redis.hget(`bull:campaign-calls:${jobId}`, "stc")) ?? 0);

test("SIGTERM core and io while idle", async (ctx) => {
  const { core, io } = await ctx.both();
  const [a, b] = await Promise.all([core.terminate(), io.terminate()]);
  assertCleanExit(a, "core");
  assertCleanExit(b, "io");
});

test("SIGTERM core mid-campaign, vendor never answers", async (ctx) => {
  const t = await ctx.seed();
  ctx.vendor.holdIf = (_e, n) => n === 1;
  const { core } = await ctx.both();
  const { jobId } = await ctx.startCampaign(t);
  await waitFor("the held request", () => ctx.vendor.held.length === 1);
  assertCleanExit(await core.terminate(), "core");
  assert.equal(await stallsOf(ctx, jobId), 0, "stall allowance spent by the stop");
  assert.equal(ctx.vendor.requests.length, 1, "a new lead was started while stopping");
  await ctx.start("core");
  await ctx.hasStatus(t, "COMPLETED");
  assert.equal(await stallsOf(ctx, jobId), 0, "stall allowance spent");
  // `io` still waits for the vendor; it gives up after 30 s.
  await waitFor("the hung call to be unknown", async () => (await ctx.statuses(t))[0] === "CALL_UNKNOWN", 35_000);
  await ctx.check(t, { requests: ONCE, unknown: 1, statuses: ["CALL_UNKNOWN", "CALLED", "CALLED", "CALLED"] });
});

test("SIGTERM io mid-campaign, vendor never answers", async (ctx) => {
  const t = await ctx.seed();
  ctx.vendor.holdIf = (_e, n) => n === 1;
  const { io } = await ctx.both();
  const { jobId } = await ctx.startCampaign(t);
  await waitFor("the held request", () => ctx.vendor.held.length === 1);
  assertCleanExit(await io.terminate(), "io");
  assert.equal((await ctx.statuses(t))[0], "CALL_UNKNOWN", "marked unknown before io left");
  await ctx.start("io");
  await ctx.hasStatus(t, "COMPLETED");
  assert.equal(await stallsOf(ctx, jobId), 0);
  await ctx.check(t, { requests: ONCE, unknown: 1, statuses: ["CALL_UNKNOWN", "CALLED", "CALLED", "CALLED"] });
});

// =====================================================================
// 4. Postponed calls (criterion 6)
// =====================================================================

const POSTPONED = "PENDING_CALL_WINDOW";
const makeDue = (ctx, t, agoMs = 60_000) =>
  ctx.db.lead.updateMany({
    where: { campaignId: t.campaignId, status: POSTPONED },
    data: { nextCallAt: new Date(Date.now() - agoMs) },
  });

test("postponed calls are made once when due, across restarts", async (ctx) => {
  const t = await ctx.seed({ leads: 3 });
  const { core } = await ctx.both({ REPEAT_WINDOW: "closed" });
  await ctx.startCampaign(t);
  await ctx.hasStatus(t, "COMPLETED");
  assert.deepEqual(await ctx.statuses(t), [POSTPONED, POSTPONED, POSTPONED]);
  await core.kill();

  const second = await ctx.start("core", { REPEAT_HOLD: "before-call:2" });
  await second.sweptAgain(3);
  assert.equal(ctx.vendor.requests.length, 0, "called before it was due");
  await makeDue(ctx, t);
  // Killed in the middle of the run the sweep started.
  await second.reached();
  await second.kill();
  const third = await ctx.start("core");
  await waitFor("every postponed call", async () => (await ctx.statuses(t)).every((s) => s === "CALLED"));
  await ctx.hasStatus(t, "COMPLETED");
  await third.sweptAgain(4);
  await ctx.check(t, { requests: [1, 1, 1] });
});

test("postponed calls: not after cancel, blocked, refused, unasked or too old", async (ctx) => {
  const due = () => ({ status: POSTPONED, nextCallAt: new Date(Date.now() - 60_000), followUpAt: null });
  const make = (extra = {}, lead = due()) =>
    ctx.seed({ leads: 1, campaign: { status: "COMPLETED" }, lead, ...extra });
  const later = { status: POSTPONED, nextCallAt: new Date(Date.now() + 3_600_000) };
  const old = { status: POSTPONED, nextCallAt: new Date(Date.now() - 8 * 86_400_000) };

  await ctx.start("io");
  const cancelled = await make({}, later);
  const refused = await make();
  const errored = await make();
  const cut = await make();
  const blocked = await make({ status: "PAST_DUE" });
  const tooOld = await make({}, old);
  ctx.billing.answer = (org) =>
    org === refused.orgId ? 402 : org === errored.orgId ? 500 : org === cut.orgId ? "cut" : 200;

  const core = await ctx.start("core");
  assert.equal((await ctx.api(cancelled, "POST", `/api/campaigns/${cancelled.campaignId}/cancel`)).status, 200);
  await makeDue(ctx, cancelled);
  // Seeded last: once it is called, the sweep has been past all the others.
  const control = await make();
  await waitFor("the control call", () => ctx.vendor.count(control.phones[0]) === 1);
  await core.sweptAgain(4);
  for (const [name, t] of Object.entries({ cancelled, refused, errored, cut, blocked, tooOld })) {
    assert.equal(ctx.vendor.count(t.phones[0]), 0, `${name}: called`);
    assert.equal(await ctx.used(t), 0, `${name}: charged`);
    assert.deepEqual(await ctx.statuses(t), [POSTPONED], `${name}: lead status`);
  }
  for (const t of [refused, errored, cut]) assert.ok(ctx.billing.asked.includes(t.orgId), "spend cap was not asked");
  assert.ok(!ctx.billing.asked.includes(tooOld.orgId));
  assert.equal((await ctx.campaign(cancelled)).status, "CANCELLED");
  assert.equal((await ctx.campaign(blocked)).status, "PAUSED_QUOTA");
  assert.equal((await ctx.campaign(refused)).status, "COMPLETED");

  // Once billing says yes, the call is made, once.
  ctx.billing.answer = () => 200;
  await waitFor("the calls after billing returns", () =>
    [refused, errored, cut].every((t) => ctx.vendor.count(t.phones[0]) === 1));
  // Paying again starts nothing by itself (CAL-124).
  await ctx.db.organization.update({ where: { id: blocked.orgId }, data: { status: "ACTIVE" } });
  await core.sweptAgain(4);
  assert.equal(ctx.vendor.count(blocked.phones[0]), 0);
  assert.equal(ctx.vendor.count(tooOld.phones[0]), 0);
  // The old one waits for someone to press Start.
  await ctx.startCampaign(tooOld);
  await ctx.hasStatus(tooOld, "COMPLETED");
  await waitFor("the runs to be recorded", async () => (await ctx.statuses(tooOld))[0] === "CALLED");
  for (const t of [control, refused, errored, cut, tooOld]) await ctx.check(t, { requests: [1] });
  assert.equal(ctx.vendor.requests.length, 5);
});

// =====================================================================
// 5. Outreach, checks read again, quota, stopped runs (criteria 7-10)
// =====================================================================

/** A sequence of two call steps and `n` recipients, due now. */
async function seedOutreach(ctx, n) {
  const t = await ctx.seed({ leads: n });
  const sequence = await ctx.db.outreachSequence.create({
    data: {
      organizationId: t.orgId,
      name: "calls",
      status: "RUNNING",
      personaFromName: "Alex",
      steps: { create: [0, 1].map((order) => ({ order, kind: "CALL", callPrompt: "Say hello." })) },
    },
  });
  const recipients = [];
  for (let i = 0; i < n; i++) {
    recipients.push(
      await ctx.db.outreachRecipient.create({
        data: {
          sequenceId: sequence.id,
          organizationId: t.orgId,
          phone: t.phones[i],
          status: "ACTIVE",
          nextActionAt: new Date(Date.now() - (n - i) * 60_000),
        },
      }),
    );
  }
  const due = (r) =>
    ctx.db.outreachRecipient.update({ where: { id: r.id }, data: { nextActionAt: new Date(Date.now() - 1_000) } });
  const get = (r) => ctx.db.outreachRecipient.findUnique({ where: { id: r.id } });
  const tick = () => ctx.queue("outreach-tick").add("tick", {}, { removeOnComplete: true });
  return { t, recipients, due, get, tick };
}

test("outreach: io killed with a call held by the vendor", async (ctx) => {
  const { t, recipients, due, get, tick } = await seedOutreach(ctx, 2);
  ctx.vendor.holdIf = (_e, n) => n === 1;
  const { io } = await ctx.both();
  await tick();
  await waitFor("the held request", () => ctx.vendor.held.length === 1);
  await io.kill();
  ctx.vendor.release();
  await ctx.start("io");
  await tick();
  await waitFor("the second recipient", async () => (await get(recipients[1])).currentStep === 1);
  // The rerun meets an open claim: it waits, it does not dial.
  await waitFor("the first to be deferred", async () => (await get(recipients[0])).nextActionAt > new Date());
  assert.equal(ctx.vendor.count(t.phones[0]), 1);
  const open = (await ctx.attempts(t)).find((a) => a.state === "CLAIMED");
  await ctx.ageClaim(open.id);
  await waitFor("unknown", async () => (await ctx.attempts(t)).some((a) => a.state === "UNKNOWN"));
  await due(recipients[0]);
  await due(recipients[1]);
  await tick();
  await waitFor("the recipient to be held", async () => (await get(recipients[0])).status === "UNKNOWN");
  await waitFor("the next step of the other", async () => (await get(recipients[1])).status === "COMPLETED");
  assert.equal(ctx.vendor.count(t.phones[0]), 1, "unknown recipient: one call, no later step");
  assert.equal(ctx.vendor.count(t.phones[1]), 2, "one call for each of the two steps");
  assert.equal(await ctx.used(t), 3);
});

test("outreach: io killed after the call, before the recipient moves on", async (ctx) => {
  const { t, recipients, get, tick } = await seedOutreach(ctx, 1);
  // Before io starts: its own timer can tick at once, and would finish this step.
  const unlock = await ctx.lockRows("OutreachRecipient", recipients[0].id);
  const { io } = await ctx.both();
  await tick();
  await ctx.someoneWaits();
  await waitFor("the call to be recorded", async () => (await ctx.attempts(t))[0]?.state === "ACCEPTED");
  await io.kill();
  await ctx.endWaiting();
  await unlock();
  assert.equal((await get(recipients[0])).currentStep, 0);
  await ctx.start("io");
  await tick();
  await waitFor("the recipient to move on", async () => (await get(recipients[0])).currentStep === 1);
  assert.equal(ctx.vendor.count(t.phones[0]), 1);
  assert.equal(await ctx.used(t), 1);
});

test("outreach: io killed after the claim, then the job is rerun", async (ctx) => {
  const { t, recipients, due, get, tick } = await seedOutreach(ctx, 1);
  const { io } = await ctx.both({}, { REPEAT_HOLD: "before-vendor:1" });
  await tick();
  await io.reached();
  await io.kill();
  await ctx.start("io");
  const open = (await ctx.attempts(t))[0];
  await ctx.ageClaim(open.id);
  await waitFor("unknown", async () => (await ctx.attempts(t))[0].state === "UNKNOWN");
  await due(recipients[0]);
  await tick();
  await waitFor("the recipient to be held", async () => (await get(recipients[0])).status === "UNKNOWN");
  assert.equal(ctx.vendor.count(t.phones[0]), 0);
  assert.equal(await ctx.used(t), 1);
});

test("do-not-call added while core was down", async (ctx) => {
  const t = await ctx.seed();
  const { core } = await ctx.both({ REPEAT_HOLD: "before-call:3" });
  await ctx.startCampaign(t);
  await core.reached();
  await core.kill();
  const phoneHash = createHash("sha256").update(`${SECRETS.DNC_HASH_PEPPER}|${t.phones[2]}`).digest("hex");
  await ctx.db.dNCEntry.create({ data: { phoneHash, organizationId: t.orgId, source: "MANUAL" } });
  await ctx.db.lead.update({ where: { id: t.leads[3].id }, data: { consentGiven: false } });
  await ctx.start("core");
  await ctx.hasStatus(t, "COMPLETED");
  await ctx.check(t, {
    requests: [1, 1, 0, 0],
    statuses: ["CALLED", "CALLED", "SKIPPED_DNC", "SKIPPED_NO_CONSENT"],
  });
});

test("call window closed while core was down", async (ctx) => {
  const t = await ctx.seed();
  const { core } = await ctx.both({ REPEAT_HOLD: "before-call:3" });
  await ctx.startCampaign(t);
  await core.reached();
  await core.kill();
  await ctx.start("core", { REPEAT_WINDOW: "closed" });
  await ctx.hasStatus(t, "COMPLETED");
  await ctx.check(t, { requests: [1, 1, 0, 0], statuses: ["CALLED", "CALLED", POSTPONED, POSTPONED] });
});

test("quota reached mid-run, then start again", async (ctx) => {
  const t = await ctx.seed({ limit: 2 });
  await ctx.both();
  const res = await ctx.api(t, "POST", `/api/campaigns/${t.campaignId}/call?force=true`);
  assert.equal(res.status, 200);
  await ctx.hasStatus(t, "PAUSED_QUOTA");
  await ctx.check(t, { requests: [1, 1, 0, 0], statuses: ["CALLED", "CALLED", "NEW", "NEW"] });
  await ctx.db.plan.updateMany({ data: { monthlyCallQuota: 100 } });
  await ctx.startCampaign(t);
  await ctx.hasStatus(t, "COMPLETED");
  await ctx.check(t, { requests: ONCE, statuses: CALLED });
});

test("second stall: STOPPED, and started again safely", async (ctx) => {
  const t = await ctx.seed();
  ctx.vendor.holdIf = () => true;
  // A third slot: BullMQ fails a twice-stalled job when a worker next takes it.
  const { core } = await ctx.both({ REPEAT_LOSE_LOCKS: "1", WORKER_CONCURRENCY: "3" });
  const { jobId } = await ctx.startCampaign(t);
  const queue = ctx.queue("campaign-calls");
  await waitFor("the job to fail as stalled", async () => (await queue.getJobState(jobId)) === "failed");
  assert.equal((await ctx.campaign(t)).status, "RUNNING");
  await ctx.ageCampaign(t);
  await ctx.hasStatus(t, "STOPPED");
  const held = ctx.vendor.held.length;
  ctx.vendor.release();
  // The old copies are still in their loops: the stopped run claims nothing.
  await waitFor("the held calls to be recorded", async () =>
    (await ctx.statuses(t)).filter((s) => s === "CALLED").length === held);
  await core.sweptAgain(3);
  assert.equal(ctx.vendor.requests.length, held, "a stopped run dialled");
  await core.kill();
  await ctx.start("core");
  await ctx.startCampaign(t);
  await ctx.hasStatus(t, "COMPLETED");
  await ctx.check(t, { requests: ONCE, statuses: CALLED });
});

test("job lost from Redis: STOPPED, and started again safely", async (ctx) => {
  const t = await ctx.seed();
  const { core } = await ctx.both({ REPEAT_HOLD: "before-call:3" });
  await ctx.startCampaign(t);
  await core.reached();
  await core.kill();
  await ctx.redis.flushdb();
  await ctx.start("core");
  await ctx.ageCampaign(t);
  await ctx.hasStatus(t, "STOPPED");
  assert.equal(ctx.vendor.requests.length, 2);
  await ctx.startCampaign(t);
  await ctx.hasStatus(t, "COMPLETED");
  await ctx.check(t, { requests: ONCE, statuses: CALLED });
});

// =====================================================================
// 6. Across organisations, and the quota under concurrency (criterion 20)
// =====================================================================

test("organisation B can't claim, start, follow up, re-arm or read A's lead", async (ctx) => {
  const a = await ctx.seed({ leads: 2 });
  const b = await ctx.seed({ leads: 1 });
  ctx.vendor.status = () => 500; // every call ends unknown
  await ctx.both();
  await ctx.startCampaign(a);
  await ctx.startCampaign(b);
  await ctx.hasStatus(a, "COMPLETED");
  await ctx.hasStatus(b, "COMPLETED");
  ctx.vendor.status = () => 201;
  assert.deepEqual(await ctx.statuses(a), ["CALL_UNKNOWN", "CALL_UNKNOWN"]);

  const before = { attempts: await ctx.attempts(a), leads: await ctx.leads(a), requests: ctx.vendor.requests.length };
  const asB = (method, path, body) => ctx.api(b, method, path, body);
  for (const [method, path, body] of [
    ["POST", `/api/campaigns/${a.campaignId}/call`],
    ["POST", `/api/campaigns/${a.campaignId}/followups`],
    ["GET", `/api/campaigns/${a.campaignId}`],
    ["POST", `/api/campaigns/${a.campaignId}/cancel`],
    ["PATCH", `/api/leads/${a.leads[0].id}/schedule-followup`, { type: "PENDING_FOLLOWUP", scheduledAt: new Date().toISOString() }],
  ]) {
    assert.equal((await asB(method, path, body)).status, 404, `B: ${method} ${path}`);
  }
  // The claim itself, asked for B with A's lead.
  const direct = await fetch(`http://127.0.0.1:${ctx.ports.io}/internal/call`, {
    method: "POST",
    headers: { "x-internal-token": SECRETS.INTERNAL_SERVICE_TOKEN, "content-type": "application/json" },
    body: JSON.stringify({ leadId: a.leads[0].id, organizationId: b.orgId, attempt: 1 }),
  });
  assert.equal(direct.status, 404, "B claimed A's lead");
  // B's own view names no time of A's.
  const own = await asB("GET", `/api/campaigns/${b.campaignId}`);
  assert.deepEqual(own.body.leads.map((l) => l.id), [b.leads[0].id]);
  assert.deepEqual(await ctx.attempts(a), before.attempts);
  assert.deepEqual(await ctx.leads(a), before.leads);
  assert.equal(ctx.vendor.requests.length, before.requests);

  // A signed webhook naming A's first attempt settles that row and no other.
  const [first, second] = before.attempts;
  const otherRows = async () => [await ctx.attempts(b), await ctx.leads(b), (await ctx.attempts(a))[1]];
  const untouched = await otherRows();
  const raw = JSON.stringify({ message: { type: "status-update", call: { id: "vc-late", name: first.id } } });
  const post = (signature) =>
    fetch(`http://127.0.0.1:${ctx.ports.io}/api/vapi/webhook`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-vapi-signature": signature },
      body: raw,
    });
  assert.equal((await post("00".repeat(32))).status, 401);
  assert.equal((await ctx.attempts(a))[0].state, "UNKNOWN");
  const signature = createHmac("sha256", SECRETS.VAPI_WEBHOOK_SECRET).update(raw).digest("hex");
  assert.equal((await post(signature)).status, 200);
  assert.equal((await post(signature)).status, 200);
  const after = await ctx.attempts(a);
  assert.equal(after[0].state, "ACCEPTED");
  assert.equal(after[0].vendorId, "vc-late");
  assert.equal(second.state, "UNKNOWN");
  assert.deepEqual(await otherRows(), untouched);
  assert.equal(await ctx.db.callLog.count({ where: { vapiCallId: "vc-late" } }), 1);
  assert.deepEqual(await ctx.statuses(a), ["CALLED", "CALL_UNKNOWN"]);
  assert.equal(await ctx.used(a), 2);
});

test("nine meterAndCharge at once with a limit of 5 pass five", async (ctx) => {
  const t = await ctx.seed({ leads: 0, limit: 5 });
  const script = `
    const { meterAndCharge } = require(${JSON.stringify(join(BUILD, "shared/dist/quota/index.js"))});
    Promise.allSettled(Array.from({ length: 9 }, () => meterAndCharge(process.env.ORG, "VAPI_CALL", 1))).then((r) => {
      console.log(JSON.stringify(r.map((x) => (x.status === "fulfilled" ? "ok" : x.reason.name))));
      process.exit(0);
    });`;
  const child = spawnSync(process.execPath, ["-e", script], {
    cwd: EMPTY_DIR,
    env: { PATH: process.env.PATH, DATABASE_URL: ctx.dbUrl, ORG: t.orgId, NODE_ENV: "production" },
    encoding: "utf8",
    timeout: 20_000,
    killSignal: "SIGKILL",
  });
  const results = JSON.parse(child.stdout.trim().split("\n").at(-1));
  assert.deepEqual(results.sort(), [...Array(4).fill("QuotaExceededError"), ...Array(5).fill("ok")]);
  assert.equal(await ctx.used(t), 5);
});

// =====================================================================
// 7. An opt-out holds however the number is written (CAL-097)
// =====================================================================

/** The same North American number, typed as people and old files write it. */
const parts = (e164) => [e164.slice(2, 5), e164.slice(5, 8), e164.slice(8)];
const written = {
  brackets: (e) => `(${parts(e)[0]}) ${parts(e)[1]}-${parts(e)[2]}`,
  zeros: (e) => `00${e.slice(1)}`,
  dots: (e) => parts(e).join("."),
  extension: (e) => `+1 ${parts(e).join(" ")} ext 5`,
};
const hashOf = (e164) => createHash("sha256").update(`${SECRETS.DNC_HASH_PEPPER}|${e164}`).digest("hex");

/** One opt-out on each list, the two text ones in another form than the lead's. */
const OPT_OUTS = {
  Blacklist: (ctx, t, phone) =>
    ctx.db.blacklist.create({ data: { organizationId: t.orgId, phoneNumber: written.zeros(phone) } }),
  // Deleted since, and on another campaign: a case may hold the called one.
  "marked lead": async (ctx, t, phone) => {
    const { id } = await ctx.db.campaign.create({ data: { name: "older", organizationId: t.orgId } });
    return ctx.db.lead.create({
      data: {
        organizationId: t.orgId,
        campaignId: id,
        businessName: "opted out",
        phone: written.extension(phone),
        status: "DO_NOT_CALL",
        doNotCall: true,
        deletedAt: new Date(),
      },
    });
  },
  "organisation's list": (ctx, t, phone) =>
    ctx.db.dNCEntry.create({ data: { organizationId: t.orgId, phoneHash: hashOf(phone), source: "MANUAL" } }),
  // As code before CAL-097 stored a spoken opt-out for a number typed with 00.
  "platform list": (ctx, _t, phone) =>
    ctx.db.dncEntry.create({ data: { phoneE164: written.zeros(phone), source: "call_hard_stop:stop" } }),
};

const askForCall = (ctx, t, i = 0) =>
  fetch(`http://127.0.0.1:${ctx.ports.io}/internal/call`, {
    method: "POST",
    headers: { "x-internal-token": SECRETS.INTERNAL_SERVICE_TOKEN, "content-type": "application/json" },
    body: JSON.stringify({ leadId: t.leads[i].id, organizationId: t.orgId, attempt: 0, aiCallerCompany: "Acme", aiSystemPrompt: "Be helpful." }),
    signal: AbortSignal.timeout(WAIT_MS),
  }).then(
    async (r) => ({ status: r.status, body: await r.json().catch(() => null) }),
    // A case that fails first must not leave this to end the whole run.
    (err) => ({ status: 0, body: err.name }),
  );

async function nothingClaimedOrCharged(ctx, t) {
  assert.equal(ctx.vendor.requests.length, 0, "vendor requests");
  assert.deepEqual(await ctx.attempts(t), [], "attempts");
  assert.equal(await ctx.used(t), 0, "units used");
}

test("opt-out in another form: a campaign calls nobody on any list", async (ctx) => {
  const t = await ctx.seed({ leads: 5 });
  await ctx.db.lead.update({ where: { id: t.leads[0].id }, data: { phone: written.brackets(t.phones[0]) } });
  for (const [i, add] of Object.values(OPT_OUTS).entries()) await add(ctx, t, t.phones[i]);
  await ctx.both();
  await ctx.startCampaign(t);
  await ctx.hasStatus(t, "COMPLETED");
  await ctx.check(t, {
    requests: [0, 0, 0, 0, 1],
    statuses: ["SKIPPED_DNC", "SKIPPED_DNC", "SKIPPED_DNC", "SKIPPED_DNC", "CALLED"],
  });
});

test("opt-out in another form: a follow-up run calls nobody on the Blacklist", async (ctx) => {
  const t = await ctx.seed({ leads: 2, campaign: { status: "COMPLETED" }, lead: DUE_FOLLOWUP });
  await OPT_OUTS.Blacklist(ctx, t, t.phones[0]);
  await ctx.both();
  const res = await ctx.api(t, "POST", `/api/campaigns/${t.campaignId}/followups`);
  assert.equal(res.status, 200);
  await ctx.check(t, { requests: [0, 1], statuses: ["SKIPPED_DNC", "CALLED"] });
});

test("opt-out in another form: a postponed call is not made", async (ctx) => {
  const lead = { status: POSTPONED, nextCallAt: new Date(Date.now() - 60_000), followUpAt: null };
  const t = await ctx.seed({ leads: 2, campaign: { status: "COMPLETED" }, lead });
  await OPT_OUTS.Blacklist(ctx, t, t.phones[0]);
  await ctx.both();
  await waitFor("both postponed leads to be handled", async () =>
    (await ctx.statuses(t)).every((s) => s !== POSTPONED && s !== "CALLING" && s !== "NEW"));
  await ctx.check(t, { requests: [0, 1], statuses: ["SKIPPED_DNC", "CALLED"] });
});

test("opt-out in another form: an outreach call is not made, and its sequence stops", async (ctx) => {
  const { t, recipients, get, tick } = await seedOutreach(ctx, 2);
  await OPT_OUTS.Blacklist(ctx, t, t.phones[0]);
  await ctx.both();
  await tick();
  await waitFor("the other recipient", async () => (await get(recipients[1])).currentStep === 1);
  await waitFor("the first to be stopped", async () => !["ACTIVE", "PENDING"].includes((await get(recipients[0])).status));
  assert.equal(ctx.vendor.count(t.phones[0]), 0);
  assert.equal(ctx.vendor.count(t.phones[1]), 1);
  assert.equal(await ctx.used(t), 1);
});

test("organisation B's opt-outs in other forms don't stop A, and A's don't stop B", async (ctx) => {
  const a = await ctx.seed({ leads: 3 });
  const b = await ctx.seed({ leads: 3 });
  await ctx.db.lead.updateMany({ where: { id: b.leads[0].id }, data: { phone: a.phones[0] } });
  await ctx.db.lead.updateMany({ where: { id: b.leads[1].id }, data: { phone: a.phones[1] } });
  await ctx.db.lead.updateMany({ where: { id: b.leads[2].id }, data: { phone: a.phones[2] } });
  for (const [i, name] of ["Blacklist", "marked lead", "organisation's list"].entries()) {
    await OPT_OUTS[name](ctx, b, a.phones[i]);
  }
  await ctx.both();
  await ctx.startCampaign(a);
  await ctx.hasStatus(a, "COMPLETED");
  assert.deepEqual(await ctx.statuses(a), ["CALLED", "CALLED", "CALLED"]);
  await ctx.startCampaign(b);
  await ctx.hasStatus(b, "COMPLETED");
  assert.deepEqual(await ctx.statuses(b), ["SKIPPED_DNC", "SKIPPED_DNC", "SKIPPED_DNC"]);
  assert.equal(ctx.vendor.requests.length, 3);
  assert.equal(await ctx.used(a), 3);
  assert.equal(await ctx.used(b), 0);
});

// Criterion 10: the first look has passed once the claim waits for the campaign.
for (const [list, add] of Object.entries(OPT_OUTS)) {
  test(`opt-out saved while the call waits for its claim: ${list}`, async (ctx) => {
    const t = await ctx.seed({ leads: 1, campaign: { status: "COMPLETED" } });
    await ctx.both();
    const unlock = await ctx.lockRows("Campaign", t.campaignId);
    const answer = askForCall(ctx, t);
    await ctx.someoneWaits();
    await add(ctx, t, t.phones[0]);
    await unlock();
    const res = await answer;
    assert.equal(res.status, 451, JSON.stringify(res.body));
    assert.equal(res.body.error, "dnc_blocked");
    await nothingClaimedOrCharged(ctx, t);
    const [lead] = await ctx.leads(t);
    assert.deepEqual([lead.status, lead.callAttempts], ["NEW", 0]);
  });
}

test("opt-out saved while a campaign call waits for its claim: the lead ends SKIPPED_DNC", async (ctx) => {
  const t = await ctx.seed({ leads: 2 });
  const { core } = await ctx.both({ REPEAT_HOLD: "before-call:1" });
  await ctx.startCampaign(t);
  await core.reached();
  const unlock = await ctx.lockRows("Campaign", t.campaignId);
  core.release();
  await ctx.someoneWaits();
  await OPT_OUTS.Blacklist(ctx, t, t.phones[0]);
  await unlock();
  await ctx.hasStatus(t, "COMPLETED");
  await ctx.check(t, { requests: [0, 1], statuses: ["SKIPPED_DNC", "CALLED"] });
});

test("opt-out saved while an outreach call waits for its claim: nothing claimed or charged", async (ctx) => {
  await ctx.both();
  // Outreach claims without the campaign's lock: hold the attempts table, which
  // the first look only reads.
  let unlock;
  const held = new Promise((r) => (unlock = r));
  let locked;
  const isLocked = new Promise((r) => (locked = r));
  const done = ctx.db.$transaction(
    async (tx) => {
      await tx.$executeRawUnsafe('LOCK TABLE "ContactAttempt" IN EXCLUSIVE MODE');
      locked();
      await held;
    },
    { timeout: 30_000 },
  );
  await isLocked;
  let outreach;
  try {
    // Only now: io's own timer, on the minute, would call before the opt-out.
    outreach = await seedOutreach(ctx, 1);
    const { t, tick } = outreach;
    await tick();
    await ctx.someoneWaits();
    await OPT_OUTS.Blacklist(ctx, t, t.phones[0]);
  } finally {
    unlock();
    await done;
  }
  const { t, recipients, get } = outreach;
  await waitFor("the recipient to be stopped", async () => !["ACTIVE", "PENDING"].includes((await get(recipients[0])).status));
  await nothingClaimedOrCharged(ctx, t);
});

// A failed query aborts a Postgres transaction: the claim must not survive it.
test("a list that can't be read at the second look: 503, nothing claimed or charged", async (ctx) => {
  const t = await ctx.seed({ leads: 1, campaign: { status: "COMPLETED" } });
  await ctx.both();
  const unlock = await ctx.lockRows("Campaign", t.campaignId);
  const answer = askForCall(ctx, t);
  await ctx.someoneWaits();
  await ctx.db.$executeRawUnsafe('ALTER TABLE "Blacklist" RENAME TO "Blacklist_away"');
  await unlock();
  const res = await answer;
  assert.equal(res.status, 503, JSON.stringify(res.body));
  assert.equal(res.body.error, "compliance_check_failed");
  await nothingClaimedOrCharged(ctx, t);
  assert.deepEqual(await ctx.statuses(t), ["NEW"]);
});

test("twelve calls of one campaign at once, half opted out while they wait: six calls, no deadlock", async (ctx) => {
  const t = await ctx.seed({ leads: 12, campaign: { status: "COMPLETED" } });
  await ctx.both();
  const unlock = await ctx.lockRows("Campaign", t.campaignId);
  const answers = t.leads.map((_l, i) => askForCall(ctx, t, i));
  // Those the connection pool lets in wait for the lock, the rest for a connection.
  await ctx.someoneWaits();
  const lists = Object.values(OPT_OUTS);
  for (let i = 0; i < 6; i++) await lists[i % lists.length](ctx, t, t.phones[i]);
  await unlock();
  const got = (await Promise.all(answers)).map((r) => r.status);
  assert.deepEqual(got, [...Array(6).fill(451), ...Array(6).fill(200)]);
  assert.deepEqual(t.phones.map((p) => ctx.vendor.count(p)), [0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 1, 1]);
  assert.equal(await ctx.used(t), 6);
  assert.equal((await ctx.attempts(t)).length, 6);
});

test("an unreadable lead is not called and the campaign completes", async (ctx) => {
  const t = await ctx.seed({ leads: 5 });
  const typed = (p) => [written.extension(p), written.zeros(p), "020 7946 0958", `${p.slice(2)} mobile`];
  for (const [i, lead] of t.leads.slice(0, 4).entries()) {
    await ctx.db.lead.update({ where: { id: lead.id }, data: { phone: typed(t.phones[i])[i] } });
  }
  await ctx.both();
  await ctx.startCampaign(t);
  await ctx.hasStatus(t, "COMPLETED");
  await ctx.check(t, {
    requests: [0, 0, 0, 0, 1],
    statuses: ["INVALID_PHONE", "INVALID_PHONE", "INVALID_PHONE", "INVALID_PHONE", "CALLED"],
  });
  assert.equal(ctx.vendor.requests.length, 1, "no other form of those numbers was dialled");
});

// =====================================================================
// 8. Demo calls (CAL-208). The demo route is on `io`; `ctx.api` asks `core`.
// =====================================================================

const DEMO_PHONE = "+12025550177";

/** One press of the demo button, or with an id the question about its call. */
async function demo(ctx, t, { id, ask } = {}) {
  const res = await fetch(`http://127.0.0.1:${ctx.ports.io}/api/demo/call${ask ? `/${ask}` : ""}`, {
    method: ask ? "GET" : "POST",
    headers: { authorization: `Bearer ${t.token}`, "content-type": "application/json" },
    ...(!ask && { body: JSON.stringify({ phone: DEMO_PHONE, name: "Demo Co", id }) }),
    signal: AbortSignal.timeout(WAIT_MS),
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

/** The signed end-of-call report of a call Vapi accepted. */
async function reportEnd(ctx, vapiCallId) {
  const raw = JSON.stringify({
    message: {
      type: "end-of-call-report",
      call: { id: vapiCallId },
      durationSeconds: 41,
      transcript: "AI: Hello.\nUser: Yes, tell me more.",
    },
  });
  const res = await fetch(`http://127.0.0.1:${ctx.ports.io}/api/vapi/webhook`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-vapi-signature": createHmac("sha256", SECRETS.VAPI_WEBHOOK_SECRET).update(raw).digest("hex"),
    },
    body: raw,
  });
  assert.equal(res.status, 200, "end-of-call report");
}

for (const [how, id] of [
  ["as ten tabs", undefined],
  ["with one id", randomUUID()],
]) {
  test(`demo: ten presses at once ${how} give one request`, async (ctx) => {
    const t = await ctx.seed({ leads: 0 });
    await ctx.both();
    const answers = await Promise.all(Array.from({ length: 10 }, () => demo(ctx, t, { id })));
    assert.deepEqual(answers.map((a) => a.status), Array(10).fill(202), JSON.stringify(answers));
    assert.equal(new Set(answers.map((a) => a.body.id)).size, 1, "one id");
    assert.equal(ctx.vendor.count(DEMO_PHONE), 1, "vendor requests");
    assert.equal(await ctx.used(t), 1);
    const attempts = await ctx.attempts(t);
    assert.deepEqual(attempts.map((a) => [a.state, a.units, a.leadId, a.campaignId]), [["ACCEPTED", 1, answers[0].body.id, null]]);
  });
}

test("demo: io killed with the request held by Vapi, then a press: no second request", async (ctx) => {
  const t = await ctx.seed({ leads: 0 });
  ctx.vendor.holdIf = () => true;
  const { io } = await ctx.both();
  const id = randomUUID();
  const lost = demo(ctx, t, { id }).then((r) => r.status, () => "lost");
  await waitFor("the held request", () => ctx.vendor.held.length === 1);
  await io.kill();
  assert.equal(await lost, "lost");
  ctx.vendor.release();
  await ctx.start("io");

  const press = async () => {
    const res = await demo(ctx, t);
    assert.deepEqual([res.status, res.body], [202, { id, alreadyRunning: true }]);
    assert.deepEqual((await demo(ctx, t, { id })).body, { id }, "the same id again");
    assert.equal(ctx.vendor.count(DEMO_PHONE), 1, "vendor requests");
  };
  await press(); // still CLAIMED
  const [open] = await ctx.attempts(t);
  assert.equal(open.state, "CLAIMED");
  await ctx.ageClaim(open.id);
  await waitFor("the claim to be unknown", async () => (await ctx.attempts(t))[0].state === "UNKNOWN");
  await press();
  assert.equal((await demo(ctx, t, { ask: id })).body.state, "IN_PROGRESS");

  await ctx.db.$executeRaw`UPDATE "ContactAttempt" SET "claimedAt" = "claimedAt" - interval '15 minutes'
                           WHERE "id" = ${open.id}`;
  assert.equal((await demo(ctx, t, { ask: id })).body.state, "UNKNOWN");
  assert.equal(ctx.vendor.count(DEMO_PHONE), 1, "nobody is called without a press");
  assert.equal(await ctx.used(t), 1, "the uncertain call counts as usage");
  ctx.vendor.holdIf = () => false;
  // Two presses at the same moment, 15 minutes later: one new call (D-021).
  const late = await Promise.all([demo(ctx, t), demo(ctx, t)]);
  assert.deepEqual(late.map((r) => r.status), [202, 202]);
  assert.equal(ctx.vendor.count(DEMO_PHONE), 2, "vendor requests");
  assert.equal(await ctx.used(t), 2);
});

test("demo: io killed during the call, the report sent twice: saved and qualified once", async (ctx) => {
  const t = await ctx.seed({ leads: 0 });
  let asked = 0;
  const leadService = await listen(ctx.ports.billing + 1, (req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", async () => {
      asked++;
      // As lead-service does: the score is kept on the lead.
      await ctx.db.lead.update({ where: { id: JSON.parse(body).leadId }, data: { interestScore: 8 } });
      res.writeHead(200, { "content-type": "application/json", connection: "close" });
      res.end(JSON.stringify({ interestScore: 8, summary: "Wants to hear more.", status: "CALLED" }));
    });
  });
  try {
    const { io } = await ctx.both({ LEAD_SERVICE_URL: `http://127.0.0.1:${ctx.ports.billing + 1}` });
    const id = randomUUID();
    assert.equal((await demo(ctx, t, { id })).status, 202);
    const [{ vendorId }] = await ctx.attempts(t);
    await io.kill();
    await ctx.start("io");
    await reportEnd(ctx, vendorId);
    await reportEnd(ctx, vendorId);
    await waitFor("the lead to be CALLED", async () => (await ctx.db.lead.findUnique({ where: { id } })).status === "CALLED");

    const logs = await ctx.db.callLog.findMany({ where: { leadId: id } });
    assert.deepEqual(logs.map((l) => [l.vapiCallId, l.status, l.duration, l.summary]), [[vendorId, "COMPLETED", 41, "Wants to hear more."]]);
    const claims = (await ctx.attempts(t)).filter((a) => a.stepKey.startsWith("after-call:"));
    assert.deepEqual(claims.map((a) => [a.stepKey, a.state]), [[`after-call:${logs[0].id}`, "ACCEPTED"]]);
    const view = await demo(ctx, t, { ask: id });
    assert.equal(view.body.state, "DONE");
    assert.equal(view.body.analyzing, false);
    assert.equal(view.body.result.analysis.isQualified, true);
    await sleep(500); // a second job would have asked by now
    assert.equal(asked, 1, "qualification requests");

    // The answer to the press was lost, say, and the call has ended meanwhile.
    const again = await demo(ctx, t, { id });
    assert.deepEqual([again.status, again.body], [202, { id }]);
    assert.equal(ctx.vendor.count(DEMO_PHONE), 1, "a second call");
    assert.equal(await ctx.used(t), 1);
    // A new press is a new call.
    const next = await demo(ctx, t);
    assert.equal(next.status, 202);
    assert.notEqual(next.body.id, id);
    assert.equal(ctx.vendor.count(DEMO_PHONE), 2);
  } finally {
    leadService.closeAllConnections();
    await new Promise((r) => leadService.close(r));
  }
});

// =====================================================================
// 9. A call whose report never arrives (CAL-210). The fake Vapi says of every
// call it is asked about that nobody answered.
// =====================================================================

/** Two io processes, each reading lost calls, over one campaign call nobody reported. */
async function lostCall(ctx, age, status) {
  const t = await ctx.seed({ leads: 1 });
  const fast = { REPEAT_LOST_TIMER: "1" };
  await ctx.both();
  await ctx.startCampaign(t);
  await ctx.hasStatus(t, "COMPLETED");
  const leadId = t.leads[0].id;
  const log = () => ctx.db.callLog.findFirst({ where: { leadId } });
  assert.equal((await log()).status, "IN_PROGRESS");
  assert.deepEqual(ctx.vendor.reads, [], "a call was read before it was 15 minutes old");

  await ctx.db.$executeRawUnsafe(`UPDATE "CallLog" SET "createdAt" = "createdAt" - interval '${age}' WHERE "leadId" = $1`, leadId);
  await Promise.all([ctx.start("io", { ...fast, PORT: String(ctx.ports.io + 4) }), ctx.start("io", { ...fast, PORT: String(ctx.ports.io + 5) })]);
  await waitFor("the result to be read", async () => (await log()).status !== "IN_PROGRESS");
  await sleep(1_500); // more rounds, and a job would have run by now

  const logs = await ctx.db.callLog.findMany({ where: { leadId } });
  assert.deepEqual(logs.map((l) => l.status), ["NO_ANSWER"]);
  assert.ok(ctx.vendor.reads.length >= 1 && ctx.vendor.reads.length <= 2, `reads: ${ctx.vendor.reads.length}`);
  // Within a day a retry becomes due (D-021); nobody is dialled by it.
  await waitFor(`the lead to be ${status}`, async () => (await ctx.statuses(t))[0] === status);
  await ctx.check(t, { requests: [1], statuses: [status] });
  const [{ nextCallAt }] = await ctx.leads(t);
  if (status === "CALLED") assert.equal(nextCallAt, null);
  else assert.ok(nextCallAt > new Date(), "the retry is due in the future");
  assert.equal(ctx.vendor.requests.length, 1, "a second request to /call");

  /** Vapi's report, late after all. */
  const reportLate = async () => {
    const raw = JSON.stringify({
      message: { type: "end-of-call-report", call: { id: logs[0].vapiCallId }, endedReason: "customer-did-not-answer" },
    });
    const res = await fetch(`http://127.0.0.1:${ctx.ports.io}/api/vapi/webhook`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-vapi-signature": createHmac("sha256", SECRETS.VAPI_WEBHOOK_SECRET).update(raw).digest("hex"),
      },
      body: raw,
    });
    assert.equal(res.status, 200, "late report");
  };
  return { t, reportLate };
}

test("a lost report, 15 minutes old, two io processes: one result, one retry due, also after the report", async (ctx) => {
  const { t, reportLate } = await lostCall(ctx, "15 minutes", "PENDING_RETRY");
  const [before] = await ctx.leads(t);
  await reportLate();
  await reportLate();
  await sleep(2_000);
  assert.deepEqual((await ctx.leads(t))[0].nextCallAt, before.nextCallAt, "the retry was put off");
  await ctx.check(t, { requests: [1], statuses: ["PENDING_RETRY"] });
});

test("a lost report, 2 days old: the result is saved, the lead stays CALLED, also after the report", async (ctx) => {
  const { t, reportLate } = await lostCall(ctx, "2 days", "CALLED");
  await reportLate();
  await sleep(2_000);
  await ctx.check(t, { requests: [1], statuses: ["CALLED"] });
  assert.equal((await ctx.leads(t))[0].nextCallAt, null);
});

// =====================================================================

async function main() {
  const admin = new PrismaClient({ datasources: { db: { url: urlFor(databaseUrl, "/postgres") } } });
  for (let slot = 1; slot <= PARALLEL; slot++) {
    const redis = new Redis(urlFor(redisUrl, `/${slot}`), { maxRetriesPerRequest: 1 });
    const size = await redis.dbsize().catch((err) => refuse(`Redis: ${err.message}`));
    redis.disconnect();
    if (size !== 0) refuse(`Redis database ${slot} is not empty; this check would delete it`);
  }

  const only = process.env.REPEAT_ONLY && new RegExp(process.env.REPEAT_ONLY);
  const queue = cases.map((c, index) => ({ ...c, index })).filter((c) => !only || only.test(c.name));
  const failures = [];
  const started = Date.now();

  async function worker(slot) {
    for (let next = queue.shift(); next; next = queue.shift()) {
      const at = Date.now();
      let ctx;
      let timer;
      try {
        ctx = await makeContext(slot, next.index, admin);
        await Promise.race([
          next.run(ctx),
          new Promise((_r, reject) => (timer = setTimeout(() => reject(new Error("case timed out")), CASE_TIMEOUT_MS))),
        ]);
        assert.deepEqual(ctx.outsideHosts(), [], "tried to reach another machine");
        if (next.known) {
          failures.push(next.name);
          console.log(`FIXED ${next.name}: passes now, so make it an ordinary case`);
        } else {
          console.log(`ok    ${next.name} (${((Date.now() - at) / 1000).toFixed(1)}s)`);
        }
      } catch (err) {
        if (next.known) {
          console.log(`KNOWN FAILURE  ${next.name}: ${err.message}`);
          continue;
        }
        failures.push(next.name);
        console.log(`FAIL  ${next.name} (${((Date.now() - at) / 1000).toFixed(1)}s)\n${err.stack}`);
        if (ctx) console.log(`${ctx.logs()}\nvendor requests by number: ${ctx.vendor.tally()}`);
      } finally {
        clearTimeout(timer);
        await ctx?.close().catch((err) => console.log(`cleanup of ${next.name}: ${err.message}`));
      }
    }
  }

  const total = queue.length;
  try {
    await Promise.all(Array.from({ length: PARALLEL }, (_v, slot) => worker(slot)));
  } finally {
    await admin.$disconnect();
    rmSync(EMPTY_DIR, { recursive: true, force: true });
  }
  const took = ((Date.now() - started) / 1000).toFixed(0);
  if (failures.length) refuse(`${failures.length} of ${total} cases failed in ${took}s: ${failures.join("; ")}`);
  console.log(`${PREFIX}: PASSED (${total} cases in ${took}s)`);
  process.exit(0);
}

await main();

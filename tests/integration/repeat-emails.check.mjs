// CAL-169 real-process check: a kill, a stop, a second job or a failed write
// never emails a person twice and loses nobody who wasn't claimed. It starts the
// built `io` bundle against real Postgres and Redis, a fake Resend that counts,
// holds, cuts or refuses, and a fake billing-service.
//
// Run by the `restart-safety` job in .github/workflows/ci.yml, after
// repeat-calls.check.mjs and with the same build:
//
//   DATABASE_URL=postgresql://...@localhost:5432/<migrated db> \
//   REDIS_URL=redis://localhost:6379 \
//     node tests/integration/repeat-emails.check.mjs
//
// Each case gets a copy of that database (so the user needs CREATEDB) and one of
// Redis databases 1-4, which must be empty. It never skips. REPEAT_ONLY=<regex>
// runs some cases; REPEAT_ROOT=<dir> runs another build of the bundle.
//
// Cold, outreach, marketing campaign and automation email. A later kind of email
// adds an entry like `COLD` or `CAMPAIGN` below and, where it behaves like the
// first two, joins `KINDS`. Campaign and automation cases turn their switch on in
// their own processes (REPEAT_CAMPAIGNS, REPEAT_AUTOMATIONS, see the preload);
// all others run with the switches as they are. Automations are sent over SMTP,
// to a fake mail server.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";


/** Billing's daily plan report asks Stripe at 05:40 UTC, whatever case is running then. It is refused too. */
const isPlanReport = (host) => {
  const now = new Date();
  return host === "api.stripe.com" && now.getUTCHours() === 5 && now.getUTCMinutes() >= 40 && now.getUTCMinutes() < 45;
};

const PREFIX = "repeat-emails check";
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
/** Cases at once. The waits are long enough for 4 on a slow CI machine. */
const PARALLEL = Number(process.env.REPEAT_PARALLEL) || 4;
const CASE_TIMEOUT_MS = 90_000;
const WAIT_MS = 30_000;

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const BUILD = process.env.REPEAT_ROOT ?? ROOT;
const PRELOAD = join(ROOT, "tests/fixtures/repeat-emails/preload.cjs");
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
if (!existsSync(join(BUILD, "bundles/io/dist/index.js"))) refuse("bundles/io is not built");
const { PrismaClient } = require(generated);
const { Redis } = require("ioredis");
const { Queue } = require("bullmq");
const jwt = require("jsonwebtoken");

const hex = () => randomBytes(24).toString("hex");
const SECRETS = {
  NEXTAUTH_SECRET: hex(),
  // io refuses to start in production without it (CAL-082).
  INTERNAL_SERVICE_TOKEN: hex(),
  DNC_HASH_PEPPER: hex(),
  VAPI_PRIVATE_KEY: `fake-vapi-${hex()}`,
  VAPI_PHONE_NUMBER_ID: "fake-phone-number",
  VAPI_WEBHOOK_SECRET: hex(),
  STRIPE_SECRET_KEY: `sk_test_fake${hex()}`,
  STRIPE_WEBHOOK_SECRET: `whsec_fake${hex()}`,
  RESEND_API_KEY: `re_fake${hex()}`,
};
/** Nothing is loaded from here: no .env file in the children's directory. */
const EMPTY_DIR = mkdtempSync(join(tmpdir(), "repeat-emails-"));

const urlFor = (base, path) => {
  const url = new URL(base);
  url.pathname = path;
  return url.toString();
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const past = (ms = 1_000) => new Date(Date.now() - ms);

async function waitFor(what, probe, ms = WAIT_MS) {
  const end = Date.now() + ms;
  for (;;) {
    const value = await probe();
    if (value) return value;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(40);
  }
}

// =====================================================================
// Fake Resend and fake billing, in this process.
// =====================================================================

function listen(port, handler) {
  const server = http.createServer(handler);
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolve(server));
  });
}

const read = (req, done) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => done(body ? JSON.parse(body) : {}));
};
const close = (server) => {
  server.closeAllConnections();
  return new Promise((r) => server.close(() => r()));
};

/** Answers that say the email certainly didn't go out. */
const REFUSALS = [400, 401, 403, 422, 429];

/**
 * One HTTP request holds one email, or a batch. `requests` has an entry for each
 * email; `holdIf(first, n)` and `status(first)` see a request's first email and
 * its number. `status`: an HTTP status, "cut" (no answer, connection closed),
 * "noid" (2xx without ids), and for a batch "short" (one id too few) or "hole"
 * (the first one missing).
 */
async function fakeResend(port) {
  const vendor = { requests: [], calls: [], held: [], holdIf: () => false, status: () => 200 };
  const answer = (first) => {
    const code = vendor.status(first);
    for (const e of first.all) e.code = code;
    if (code === "cut") return first.res.socket?.destroy();
    const ids = first.all.map(() => ({ id: `re-${randomUUID()}` }));
    const ok = { noid: {}, short: { data: ids.slice(1) }, hole: { data: [{}, ...ids.slice(1)] } };
    const status = code in ok ? 200 : code;
    const body = code === 200 ? (first.batch ? { data: ids } : ids[0]) : (ok[code] ?? { message: "fake error" });
    first.res.writeHead(status, { "content-type": "application/json", connection: "close" });
    first.res.end(JSON.stringify(body));
  };
  const handler = (req, res) =>
    read(req, (body) => {
      const batch = Array.isArray(body);
      const all = (batch ? body : [body]).map((m) => ({ from: m.from ?? "", to: m.to, subject: m.subject, replyTo: m.reply_to, res }));
      const first = Object.assign(all[0], { all, batch, call: vendor.calls.push(all) });
      vendor.requests.push(...all);
      if (vendor.holdIf(first, first.call)) vendor.held.push(first);
      else answer(first);
    });
  vendor.up = async () => (vendor.server = await listen(port, handler));
  /** Connections are refused from here until `up`. */
  vendor.down = () => close(vendor.server);
  /** Answers what is held, and holds nothing from now on. */
  vendor.release = () => {
    vendor.holdIf = () => false;
    vendor.held.splice(0).forEach(answer);
  };
  /** Answers one held request; the others stay. */
  vendor.releaseOne = (i = 0) => answer(vendor.held.splice(i, 1)[0]);
  await vendor.up();
  return vendor;
}

async function fakeBilling(port) {
  const billing = { asked: [], released: [], reports: [], answer: () => 200 };
  billing.server = await listen(port, (req, res) =>
    read(req, ({ orgId }) => {
      if (req.url === "/internal/usage/report") billing.reports.push(orgId);
      else if (req.url === "/internal/spend-cap/release") billing.released.push(orgId);
      else billing.asked.push(orgId);
      res.writeHead(billing.answer(orgId), { "content-type": "application/json", connection: "close" });
      res.end(JSON.stringify({ scope: "daily" }));
    }),
  );
  return billing;
}

// =====================================================================
// The two kinds of email of this PR, behind one shape.
// =====================================================================

const STEP_ONE = "Quick question about your shop";
const STEP_TWO = "Following up on my note";
const BODY = "<p>Hello, I wanted to ask you one short question about how you handle new enquiries today.</p>";
/** A time zone where it is about noon now, so that the window is open whenever this runs. */
const NOON = (() => {
  const offset = new Date().getUTCHours() - 12; // Etc/GMT+N is N hours behind UTC
  return offset === 0 ? "Etc/GMT" : `Etc/GMT${offset > 0 ? "+" : ""}${offset}`;
})();
const WINDOW = { sendingDays: [1, 2, 3, 4, 5, 6, 7], sendingStartHour: 0, sendingEndHour: 24, defaultTimezone: NOON };

const COLD = {
  name: "cold",
  tickQueue: "cold-sequence-tick",
  sequences: "coldSequence",
  recipients: "coldRecipient",
  table: "ColdRecipient",
  dueField: "nextSendAt",
  async seed(ctx, orgId, emails) {
    const sequence = await ctx.db.coldSequence.create({
      data: {
        organizationId: orgId,
        name: "cold",
        status: "RUNNING",
        personaFromName: "Alex",
        ...WINDOW,
        steps: {
          create: [STEP_ONE, STEP_TWO].map((subjectTemplate, order) => ({
            order,
            waitDays: order * 3,
            subjectTemplate,
            bodyTemplate: BODY,
          })),
        },
      },
      include: { steps: { orderBy: { order: "asc" } } },
    });
    const recipients = [];
    for (const [i, email] of emails.entries()) {
      recipients.push(
        await ctx.db.coldRecipient.create({
          data: {
            sequenceId: sequence.id,
            organizationId: orgId,
            email,
            status: "ACTIVE",
            nextSendAt: past((emails.length - i) * 60_000), // sent in this order
          },
        }),
      );
    }
    return { sequence, recipients };
  },
  pending: (r) => r.status === "ACTIVE" && r.currentStep === 0 && r.nextSendAt !== null,
  moved: (r) => r.currentStep === 1,
  assertHeld(r, why) {
    assert.deepEqual([r.status, r.currentStep, r.nextSendAt], ["ACTIVE", 0, null], `held: ${why}`);
  },
  assertRefused(r) {
    assert.deepEqual([r.status, r.currentStep, r.nextSendAt], ["ACTIVE", 0, null], "refused for good: held");
  },
};

const OUTREACH = {
  name: "outreach",
  tickQueue: "outreach-tick",
  sequences: "outreachSequence",
  recipients: "outreachRecipient",
  table: "OutreachRecipient",
  dueField: "nextActionAt",
  async seed(ctx, orgId, emails) {
    const sequence = await ctx.db.outreachSequence.create({
      data: {
        organizationId: orgId,
        name: "outreach",
        status: "RUNNING",
        personaFromName: "Alex",
        ...WINDOW,
        steps: {
          create: [STEP_ONE, STEP_TWO].map((subjectTemplate, order) => ({
            order,
            kind: "EMAIL",
            waitDays: order * 3,
            subjectTemplate,
            bodyTemplate: BODY,
          })),
        },
      },
    });
    const recipients = [];
    for (const [i, email] of emails.entries()) {
      recipients.push(
        await ctx.db.outreachRecipient.create({
          data: {
            sequenceId: sequence.id,
            organizationId: orgId,
            email,
            phone: `+1202555${String(1000 + i)}`,
            status: "ACTIVE",
            nextActionAt: past((emails.length - i) * 60_000),
          },
        }),
      );
    }
    return { sequence, recipients };
  },
  pending: (r) => r.status === "ACTIVE" && r.currentStep === 0 && r.nextActionAt !== null,
  moved: (r) => r.currentStep === 1,
  assertHeld(r, why) {
    assert.deepEqual([r.status, r.currentStep, r.nextActionAt], ["UNKNOWN", 0, null], `held: ${why}`);
  },
  assertRefused(r) {
    assert.deepEqual([r.status, r.currentStep, r.nextActionAt], ["STOPPED", 0, null], "refused for good: stopped");
  },
};

const KINDS = [COLD, OUTREACH];

// =====================================================================
// One case: its own database, Redis database, ports, vendor and processes.
// =====================================================================

async function makeContext(slot, index, admin) {
  const dbName = `repeat_emails_${process.pid}_${index}`;
  await admin.$executeRawUnsafe(`CREATE DATABASE ${dbName} TEMPLATE ${template}`);
  const dbUrl = urlFor(databaseUrl, `/${dbName}`);
  const db = new PrismaClient({ datasources: { db: { url: dbUrl } } });
  const redisDbUrl = urlFor(redisUrl, `/${slot + 1}`);
  const redis = new Redis(redisDbUrl, { maxRetriesPerRequest: null });
  const base = 21_200 + slot * 10;
  const ports = { io: base, io2: base + 1, vendor: base + 2, billing: base + 3, mail: base + 4 };
  const vendor = await fakeResend(ports.vendor);
  const billing = await fakeBilling(ports.billing);
  const procs = [];
  const queues = new Map();
  const cleanups = [];
  const addresses = new Set();

  const ctx = { db, redis, vendor, billing, ports };
  /** Runs after the processes are gone. */
  ctx.onClose = (fn) => cleanups.push(fn);
  ctx.private = (email) => addresses.add(email);

  ctx.queue = (name) => {
    if (!queues.has(name)) queues.set(name, new Queue(name, { connection: redis }));
    return queues.get(name);
  };

  /** Starts the built bundle. `env` is how a case asks for a hold or a switch. */
  ctx.start = async (env = {}, port = ports.io) => {
    const self = `http://127.0.0.1:${port}`;
    const nowhere = "http://127.0.0.1:1";
    const child = spawn(process.execPath, ["--require", PRELOAD, join(BUILD, "bundles/io/dist/index.js")], {
      cwd: EMPTY_DIR,
      stdio: ["ignore", "pipe", "pipe", "ipc"],
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        ...(process.env.TZ && { TZ: process.env.TZ }),
        NODE_ENV: "production",
        // For the unsubscribe links, which are never opened here.
        APP_URL: "http://app.invalid",
        LOG_LEVEL: "info",
        SECRETS_BACKEND: "env",
        COLD_EMAIL_SENDING_ENABLED: "true",
        ...SECRETS,
        DATABASE_URL: dbUrl,
        REDIS_URL: redisDbUrl,
        PORT: String(port),
        BILLING_SERVICE_URL: `http://127.0.0.1:${ports.billing}`,
        CALLING_SERVICE_URL: self,
        NOTIFICATION_SERVICE_URL: self,
        LEAD_SERVICE_URL: nowhere,
        CAMPAIGN_SERVICE_URL: nowhere,
        CRM_SERVICE_URL: nowhere,
        ANALYTICS_SERVICE_URL: nowhere,
        REPEAT_VENDOR_PORT: String(ports.vendor),
        ...env,
      },
    });
    const proc = { child, log: "", held: null, refused: [], sweeps: 0, triggered: new Map() };
    const keep = (data) => (proc.log += data);
    child.stdout.on("data", keep);
    child.stderr.on("data", keep);
    child.on("message", (m) => {
      if (m.held) proc.held = m.held;
      if (m.refused && !isPlanReport(m.refused)) proc.refused.push(m.refused);
      if (m.sweep) proc.sweeps++;
      if (m.triggered) proc.triggered.set(m.triggered, m);
    });
    proc.exited = new Promise((resolve) => child.once("exit", (code, signal) => resolve({ code, signal })));
    procs.push(proc);

    const alive = () => {
      if (child.exitCode !== null) throw new Error(`io exited ${child.exitCode} at boot`);
    };
    await waitFor("io to listen", () => (alive(), fetch(`${self}/health`).then((r) => r.ok, () => false)));
    // Its workers start after the server; wait for the last of them.
    await waitFor("io workers", () => (alive(), proc.log.includes("automation workers booted")));

    proc.kill = async () => {
      child.kill("SIGKILL");
      await proc.exited;
    };
    proc.reached = () => waitFor(`io to reach ${env.REPEAT_HOLD}`, () => proc.held);
    proc.release = () => child.send("release");
    /** Calls `enqueueAutomationRun` in this process: no trigger passes an address yet. */
    proc.trigger = async (...args) => {
      const id = randomUUID();
      child.send({ trigger: args, id });
      return waitFor("the trigger to return", () => proc.triggered.get(id));
    };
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

  // ---- data -----------------------------------------------------------

  /** An organisation with its own sender domain and one two-step sequence. */
  ctx.seed = async (kind, { n = 1, emails, limit = null } = {}) => {
    const id = randomUUID().slice(0, 8);
    const plan =
      (await db.plan.findFirst()) ??
      (await db.plan.create({
        data: {
          tier: "PRO",
          name: "pro",
          stripePriceId: `price_${id}`,
          monthlyCallQuota: 100,
          monthlyLeadQuota: 100,
          seatLimit: 5,
          priceCents: 0,
          maxEmailsPerMonth: limit,
        },
      }));
    const org = await db.organization.create({
      data: { name: `Org ${id}`, status: "ACTIVE", subscription: { create: { planId: plan.id, status: "ACTIVE" } } },
    });
    // This month's row, so that a case can lock it and hold a claim uncommitted.
    const now = new Date();
    const usage = await db.usageRecord.create({
      data: {
        organizationId: org.id,
        periodStart: new Date(now.getFullYear(), now.getMonth(), 1),
        periodEnd: new Date(now.getFullYear(), now.getMonth() + 1, 1),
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
    const domain = await db.coldEmailDomain.create({
      data: {
        domain: `${id}.send.test`,
        organizationId: org.id,
        status: "ACTIVE",
        spfVerified: true,
        dkimVerified: true,
        dmarcVerified: true,
        dailyCapCurrent: 1000,
      },
    });
    await db.coldEmailSender.create({
      data: { domainId: domain.id, fromEmail: `alex@${id}.send.test`, fromName: "Alex", dailyCap: 1000 },
    });
    const to = emails ?? Array.from({ length: n }, (_v, i) => `person${i + 1}-${id}@prospect.test`);
    to.forEach((a) => addresses.add(a));
    const { sequence, recipients } = await kind.seed(ctx, org.id, to);
    const ids = { orgId: org.id, planId: plan.id, usageId: usage.id, domainId: domain.id, from: `@${id}.send.test` };
    return { kind, token, sequence, recipients, emails: to, ...ids };
  };

  ctx.rows = async (t) => {
    const rows = await db[t.kind.recipients].findMany({ where: { sequenceId: t.sequence.id } });
    return t.recipients.map((r) => rows.find((x) => x.id === r.id));
  };
  ctx.attempts = (t) =>
    db.contactAttempt.findMany({ where: { organizationId: t.orgId }, orderBy: { claimedAt: "asc" } });
  ctx.sends = (t) => db.coldSend.findMany({ where: { organizationId: t.orgId }, orderBy: { createdAt: "asc" } });
  ctx.used = async (t) => {
    const rows = await db.usageRecord.findMany({ where: { organizationId: t.orgId } });
    return rows.reduce((n, r) => n + r.emailsSent, 0);
  };
  ctx.totalSent = async (t) => (await db[t.kind.sequences].findUnique({ where: { id: t.sequence.id } })).totalSent;
  /** Only of those still running: a stopped or held outreach recipient has no next date. */
  ctx.makeDue = (t, ids = t.recipients.map((r) => r.id)) =>
    db[t.kind.recipients].updateMany({
      where: { id: { in: ids }, status: "ACTIVE" },
      data: { [t.kind.dueField]: past() },
    });
  ctx.optOut = (email, organizationId) =>
    db.emailSuppression.create({ data: { email: email.toLowerCase(), organizationId, reason: "UNSUBSCRIBED" } });

  /** Requests for one person and step that may have reached them. */
  ctx.got = (t, email, subject = STEP_ONE) =>
    vendor.requests.filter(
      (r) => r.from.includes(t.from) && r.to === email && r.subject === subject && !REFUSALS.includes(r.code),
    ).length;
  ctx.asked = (email) => vendor.requests.filter((r) => r.to === email).length;
  ctx.assertNobodyTwice = () => {
    const counts = {};
    for (const r of vendor.requests) {
      if (REFUSALS.includes(r.code)) continue;
      // By sender too: two organisations may write to one address.
      const key = `${r.from} | ${r.to} | ${r.subject}`;
      counts[key] = (counts[key] ?? 0) + 1;
    }
    assert.deepEqual(Object.entries(counts).filter(([, n]) => n > 1), [], "emailed twice");
  };

  // ---- driving --------------------------------------------------------

  const busy = async (name, states) => {
    const counts = await ctx.queue(name).getJobCounts(...states);
    return states.reduce((n, s) => n + (counts[s] ?? 0), 0);
  };
  /** No job waits or runs, also none left behind by a killed process. */
  ctx.idle = () =>
    waitFor("the queues to be empty", async () => {
      // A repeat job is always delayed in the tick queues.
      for (const q of ["cold-sequence-tick", "outreach-tick"]) if (await busy(q, ["active", "waiting"])) return false;
      return !(await busy("cold-send", ["active", "waiting", "delayed"]));
    });
  ctx.addTick = (kind) => ctx.queue(kind.tickQueue).add("tick", {}, { removeOnComplete: true, removeOnFail: true });
  ctx.tick = async (kind) => {
    const job = await ctx.addTick(kind);
    await waitFor("the tick to end", async () => !(await ctx.queue(kind.tickQueue).getJob(job.id)));
    await ctx.idle();
  };

  /** A claim older than the timer allows, as two minutes later. */
  ctx.ageClaims = (t) =>
    db.$executeRaw`UPDATE "ContactAttempt" SET "claimedAt" = "claimedAt" - interval '3 minutes'
                   WHERE "organizationId" = ${t.orgId} AND "state" = 'CLAIMED'`;
  ctx.noOpenClaim = (t) =>
    waitFor("no claim left open", async () => (await ctx.attempts(t)).every((a) => a.state !== "CLAIMED"));

  /**
   * After a restart: jobs left behind run, abandoned claims become unknown, and
   * everything put off is made due, twice.
   */
  ctx.settle = async (t) => {
    await ctx.tick(t.kind);
    await ctx.ageClaims(t);
    await ctx.noOpenClaim(t);
    for (let round = 0; round < 2; round++) {
      const pending = (await ctx.rows(t)).filter(t.kind.pending).map((r) => r.id);
      if (pending.length) await ctx.makeDue(t, pending);
      await ctx.tick(t.kind);
    }
  };

  /**
   * What each recipient's first step came to:
   *   sent     one request, accepted, moved on
   *   unknown  one request, result not known, held
   *   missed   claimed but never asked for, held
   *   refused  refused for good, unit back
   *   none     never claimed, never asked for
   */
  ctx.check = async (t, expected, { usedBefore = 0 } = {}) => {
    const attempts = await ctx.attempts(t);
    const sends = await ctx.sends(t);
    const rows = await ctx.rows(t);
    ctx.assertNobodyTwice();
    for (const [i, outcome] of expected.entries()) {
      const who = `recipient ${i + 1} (${outcome})`;
      const email = t.emails[i];
      const own = attempts.filter((a) => a.destination === email.toLowerCase() && /^(cold:[^:]+:0$|outreach:[^:]+:0:)/.test(a.stepKey));
      const state = { sent: "ACCEPTED", unknown: "UNKNOWN", missed: "UNKNOWN", refused: "RELEASED" }[outcome];
      assert.equal(ctx.got(t, email), outcome === "sent" || outcome === "unknown" ? 1 : 0, `${who}: emails`);
      assert.deepEqual(own.map((a) => a.state), state ? [state] : [], `${who}: claim`);
      if (outcome === "none") continue;
      const send = sends.find((s) => s.id === own[0].recipientId);
      const sendStatus = { ACCEPTED: "SENT", UNKNOWN: "UNKNOWN", RELEASED: "FAILED" }[state];
      assert.equal(send?.status, sendStatus, `${who}: the send's row`);
      if (outcome === "sent") assert.ok(t.kind.moved(rows[i]), `${who}: did not move on`);
      else if (outcome === "refused") t.kind.assertRefused(rows[i]);
      else t.kind.assertHeld(rows[i], who);
    }
    const counted = attempts.filter((a) => a.state === "ACCEPTED" || a.state === "UNKNOWN").length;
    assert.equal(await ctx.used(t), usedBefore + counted, "emailsSent and accepted plus unknown attempts");
    assert.equal(attempts.reduce((n, a) => n + a.units, 0), counted, "units on the attempts");
    assert.equal(attempts.filter((a) => a.state === "CLAIMED").length, 0, "claims left open");
    assert.equal(sends.filter((s) => s.status === "QUEUED").length, 0, "rows left QUEUED");
    assert.equal(await ctx.totalSent(t), attempts.filter((a) => a.state === "ACCEPTED").length, "totalSent");
  };

  /**
   * Days later, or after an out-of-office reply made everyone due: the second
   * step goes to those whose first was accepted, and to nobody else.
   */
  ctx.later = async (t, expected, options) => {
    for (let round = 0; round < 2; round++) {
      await ctx.makeDue(t);
      await ctx.tick(t.kind);
    }
    ctx.assertNobodyTwice();
    for (const [i, outcome] of expected.entries()) {
      assert.equal(ctx.got(t, t.emails[i]), outcome === "sent" || outcome === "unknown" ? 1 : 0, `recipient ${i + 1}: step one again`);
      assert.equal(ctx.got(t, t.emails[i], STEP_TWO), outcome === "sent" ? 1 : 0, `recipient ${i + 1}: step two after ${outcome}`);
    }
    const counted = (await ctx.attempts(t)).filter((a) => a.state === "ACCEPTED" || a.state === "UNKNOWN").length;
    assert.equal(await ctx.used(t), (options?.usedBefore ?? 0) + counted, "emailsSent after the second step");
  };

  ctx.finish = async (t, expected, options) => {
    await ctx.settle(t);
    await ctx.check(t, expected, options);
    await ctx.later(t, expected, options);
  };

  // ---- locks ----------------------------------------------------------

  /** Holds what `take` locks until the returned function is called. */
  ctx.lockWith = async (take) => {
    let unlock;
    const held = new Promise((r) => (unlock = r));
    let locked;
    const isLocked = new Promise((r) => (locked = r));
    const done = db.$transaction(
      async (tx) => {
        await take(tx);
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
  ctx.lockRows = (table, id, strength = "FOR UPDATE") => {
    assert.match(table, /^[A-Za-z]+$/);
    return ctx.lockWith((tx) => tx.$queryRawUnsafe(`SELECT 1 FROM "${table}" WHERE "id" = $1 ${strength}`, id));
  };
  const waiting = () => db.$queryRaw`SELECT pid FROM pg_stat_activity
    WHERE datname = current_database() AND wait_event_type = 'Lock'`;
  ctx.someoneWaits = (n = 1) =>
    waitFor(`${n} queries to wait on a lock`, async () => (await waiting()).length >= n);
  /** A killed process's waiting query must not run once the lock goes. */
  ctx.endWaiting = async () => {
    for (const { pid } of await waiting()) await db.$queryRaw`SELECT pg_terminate_backend(${pid}::int)::text`;
  };

  /**
   * The next `times` writes of a sent result fail. In the statement, not at
   * COMMIT: Prisma 5 reports a transaction whose COMMIT Postgres refused as saved.
   */
  ctx.failSavingSent = async (times) => {
    assert.ok(Number.isInteger(times));
    await db.$executeRawUnsafe(`CREATE SEQUENCE injected_failures`);
    await db.$executeRawUnsafe(`CREATE FUNCTION inject_failure() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.status = 'SENT' AND nextval('injected_failures') <= ${times} THEN RAISE EXCEPTION 'injected'; END IF;
        RETURN NEW;
      END $$`);
    await db.$executeRawUnsafe(
      `CREATE TRIGGER inject_failure BEFORE UPDATE ON "ColdSend" FOR EACH ROW EXECUTE FUNCTION inject_failure()`,
    );
  };

  ctx.api = async (t, path, { method = "GET", body } = {}) => {
    const res = await fetch(`http://127.0.0.1:${ports.io}${path}`, {
      method,
      headers: { authorization: `Bearer ${t.token}`, ...(body && { "content-type": "application/json" }) },
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(WAIT_MS),
    });
    return { status: res.status, body: await res.json().catch(() => null) };
  };

  ctx.tally = () => {
    const counts = {};
    for (const r of vendor.requests) counts[`${r.to.split("-")[0]} ${r.code ?? "held"}`] = (counts[`${r.to.split("-")[0]} ${r.code ?? "held"}`] ?? 0) + 1;
    return Object.entries(counts).map(([k, n]) => `${k} x${n}`).join(", ") || "none";
  };
  ctx.outsideHosts = () => procs.flatMap((p) => p.refused);
  ctx.assertNothingPrivateLogged = () => {
    for (const p of procs) {
      for (const email of addresses) {
        assert.ok(!p.log.toLowerCase().includes(email.toLowerCase()), "an address is in the log");
      }
      assert.doesNotMatch(p.log, /(cold|outreach):[a-z0-9]{20,}:\d/, "a step key is in the log");
      assert.doesNotMatch(p.log, /marketing:[a-z0-9]{20,}:/, "a step key is in the log");
    }
  };
  ctx.logs = () => procs.map((p, i) => `---- io ${i + 1} ----\n${p.log.slice(-3_000)}`).join("\n");

  ctx.close = async () => {
    for (const p of procs) if (p.child.exitCode === null && p.child.signalCode === null) p.child.kill("SIGKILL");
    await Promise.all(procs.map((p) => p.exited));
    await Promise.all([close(vendor.server), close(billing.server)]);
    await Promise.all(cleanups.map((c) => c().catch(() => {})));
    await Promise.all([...queues.values()].map((q) => q.close()));
    await redis.flushdb();
    redis.disconnect();
    await db.$disconnect();
    await admin.$executeRawUnsafe(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
  };
  return ctx;
}

const cases = [];
const test = (name, run) => cases.push({ name, run });
/** A real bug: reported, and the check still passes. Fails the check once fixed. */
test.knownFailure = (name, run) => cases.push({ name, run, known: true });

const SENT3 = ["sent", "sent", "sent"];
const around = (second) => ["sent", second, "sent"];

for (const kind of KINDS) {
  const k = kind.name;

  // ===================================================================
  // 1. SIGKILL at each point (criteria 1, 2, 3, 9)
  // ===================================================================

  test(`${k}: SIGKILL before the claim`, async (ctx) => {
    const t = await ctx.seed(kind, { n: 3 });
    const io = await ctx.start({ REPEAT_HOLD: "before-claim:2" });
    await ctx.addTick(kind);
    await io.reached();
    await io.kill();
    await ctx.start();
    await ctx.finish(t, SENT3);
  });

  test(`${k}: SIGKILL while the claim's transaction is open`, async (ctx) => {
    const t = await ctx.seed(kind, { n: 3 });
    const unlock = await ctx.lockRows("UsageRecord", t.usageId);
    const io = await ctx.start();
    await ctx.addTick(kind);
    await ctx.someoneWaits();
    assert.equal(ctx.vendor.requests.length, 0, "asked before the claim committed");
    await io.kill();
    await ctx.endWaiting();
    await unlock();
    assert.deepEqual([(await ctx.attempts(t)).length, (await ctx.sends(t)).length], [0, 0], "half a claim was kept");
    await ctx.start();
    await ctx.finish(t, SENT3);
  });

  test(`${k}: SIGKILL after the charge, before the claim commits: no unit is kept`, async (ctx) => {
    const t = await ctx.seed(kind, { n: 3 });
    const sender = await ctx.db.coldEmailSender.findFirst({ where: { domainId: t.domainId } });
    // The send's row points at the sender, so it can't be written: the last write of the claim.
    const unlock = await ctx.lockRows("ColdEmailSender", sender.id);
    const io = await ctx.start();
    await ctx.addTick(kind);
    await ctx.someoneWaits();
    assert.equal(await ctx.used(t), 0, "a unit was committed before the claim");
    await io.kill();
    await ctx.endWaiting();
    await unlock();
    assert.deepEqual([(await ctx.attempts(t)).length, await ctx.used(t)], [0, 0], "a part of the claim was kept");
    await ctx.start();
    await ctx.finish(t, SENT3);
  });

  test(`${k}: SIGKILL after the claim, before the request`, async (ctx) => {
    const t = await ctx.seed(kind, { n: 3 });
    const io = await ctx.start({ REPEAT_HOLD: "before-vendor:2" });
    await ctx.addTick(kind);
    await io.reached();
    await io.kill();
    await ctx.start();
    await ctx.finish(t, around("missed"));
  });

  test(`${k}: SIGKILL while Resend holds the request`, async (ctx) => {
    const t = await ctx.seed(kind, { n: 3 });
    ctx.vendor.holdIf = (_e, n) => n === 2;
    const io = await ctx.start();
    await ctx.addTick(kind);
    await waitFor("the held request", () => ctx.vendor.held.length === 1);
    await io.kill();
    ctx.vendor.release();
    await ctx.start();
    await ctx.finish(t, around("unknown"));
  });

  test(`${k}: SIGKILL after the answer, before it is saved`, async (ctx) => {
    const t = await ctx.seed(kind, { n: 3 });
    const io = await ctx.start({ REPEAT_HOLD: "after-answer:2" });
    await ctx.addTick(kind);
    await io.reached();
    await io.kill();
    await ctx.start();
    await ctx.finish(t, around("unknown"));
  });

  test(`${k}: SIGKILL after the result is saved`, async (ctx) => {
    const t = await ctx.seed(kind, { n: 3 });
    // The sender's daily count is the first write after the result.
    const unlock = await ctx.lockRows("ColdEmailDomain", t.domainId);
    const io = await ctx.start();
    await ctx.addTick(kind);
    await ctx.someoneWaits();
    assert.deepEqual((await ctx.attempts(t)).map((a) => a.state), ["ACCEPTED"]);
    await io.kill();
    await ctx.endWaiting();
    await unlock();
    await ctx.start();
    await ctx.finish(t, SENT3);
  });

  test(`${k}: SIGKILL after the claim, then Redis is emptied`, async (ctx) => {
    const t = await ctx.seed(kind, { n: 3 });
    const io = await ctx.start({ REPEAT_HOLD: "before-vendor:2" });
    await ctx.addTick(kind);
    await io.reached();
    await io.kill();
    await ctx.redis.flushdb();
    await ctx.start();
    await ctx.finish(t, around("missed"));
  });

  test(`${k}: killed twice, at the request and again after the restart`, async (ctx) => {
    const t = await ctx.seed(kind, { n: 3 });
    const first = await ctx.start({ REPEAT_HOLD: "before-vendor:1" });
    await ctx.addTick(kind);
    await first.reached();
    await first.kill();
    const second = await ctx.start({ REPEAT_HOLD: "after-answer:1" });
    await ctx.addTick(kind);
    await second.reached();
    await second.kill();
    await ctx.start();
    await ctx.finish(t, ["missed", "unknown", "sent"]);
  });

  // ===================================================================
  // 2. A write that fails, and a claim that expires, after the send
  // ===================================================================

  test(`${k}: saving the result fails twice after the send, then works`, async (ctx) => {
    const t = await ctx.seed(kind);
    await ctx.failSavingSent(2);
    await ctx.start();
    await ctx.tick(kind);
    await ctx.check(t, ["sent"]);
    await ctx.later(t, ["sent"]);
  });

  test(`${k}: saving the result always fails after the send`, async (ctx) => {
    const t = await ctx.seed(kind);
    await ctx.failSavingSent(1_000_000);
    await ctx.start();
    await ctx.tick(kind);
    const [row] = await ctx.rows(t);
    assert.deepEqual(
      [(await ctx.attempts(t))[0].state, (await ctx.sends(t))[0].status, row.currentStep, await ctx.totalSent(t)],
      ["CLAIMED", "QUEUED", 0, 0],
      "a part of the result was kept",
    );
    await ctx.finish(t, ["unknown"]);
  });

  test(`${k}: the claim expires while its accepted result is being saved`, async (ctx) => {
    const t = await ctx.seed(kind);
    const io = await ctx.start({ REPEAT_HOLD: "after-answer:1" });
    await ctx.addTick(kind);
    await io.reached();
    await ctx.ageClaims(t);
    await waitFor("the row to be unknown", async () => (await ctx.sends(t))[0].status === "UNKNOWN");
    io.release();
    await ctx.idle();
    await ctx.check(t, ["sent"]);
    await ctx.later(t, ["sent"]);
  });

  test(`${k}: the claim expires while a 500 is being saved: held at once`, async (ctx) => {
    const t = await ctx.seed(kind);
    ctx.vendor.status = () => 500;
    const io = await ctx.start({ REPEAT_HOLD: "after-answer:1" });
    await ctx.addTick(kind);
    await io.reached();
    await ctx.ageClaims(t);
    await waitFor("the row to be unknown", async () => (await ctx.sends(t))[0].status === "UNKNOWN");
    io.release();
    await ctx.idle();
    await ctx.check(t, ["unknown"]);
    await ctx.later(t, ["unknown"]);
  });

  test(`${k}: the claim expires while a 429 is being saved: held, never asked again`, async (ctx) => {
    const t = await ctx.seed(kind);
    ctx.vendor.status = () => 429;
    const io = await ctx.start({ REPEAT_HOLD: "after-answer:1" });
    await ctx.addTick(kind);
    await io.reached();
    await ctx.ageClaims(t);
    await waitFor("the row to be unknown", async () => (await ctx.sends(t))[0].status === "UNKNOWN");
    io.release();
    await ctx.idle();
    ctx.vendor.status = () => 200;
    await ctx.settle(t);
    assert.equal(ctx.asked(t.emails[0]), 1);
    assert.deepEqual((await ctx.attempts(t)).map((a) => a.state), ["UNKNOWN"]);
    assert.equal(await ctx.used(t), 1);
    t.kind.assertHeld((await ctx.rows(t))[0], "expired");
  });

  // ===================================================================
  // 4. What Resend answers (criteria 3, 5, 9)
  // ===================================================================

  const UNCLEAR = {
    "a 500": { status: 500 },
    "a 503": { status: 503 },
    "a cut connection": { status: "cut" },
    "a 200 without an id": { status: "noid" },
    "no answer within the time limit": { hold: true, env: { REPEAT_VENDOR_TIMEOUT_MS: "800" } },
  };
  for (const [what, { status, hold, env }] of Object.entries(UNCLEAR)) {
    test(`${k}: ${what}: one request, unknown, nothing later`, async (ctx) => {
      const t = await ctx.seed(kind);
      if (status) ctx.vendor.status = () => status;
      if (hold) ctx.vendor.holdIf = () => true;
      await ctx.start(env);
      await ctx.tick(kind);
      ctx.vendor.status = () => 200;
      ctx.vendor.release();
      // First what the person receives, then what was written down.
      await ctx.later(t, ["unknown"]);
      await ctx.check(t, ["unknown"]);
      assert.equal(ctx.billing.reports.length, 0, "billed an email we can't confirm");
    });
  }

  /** No claim held and no unit; due again in about 30 minutes; then sent once. */
  async function triedLater(ctx, t, requestsAtFirst) {
    assert.equal(ctx.asked(t.emails[0]), requestsAtFirst);
    assert.deepEqual((await ctx.attempts(t)).map((a) => [a.state, a.units]), [["RELEASED", 0]]);
    assert.equal(await ctx.used(t), 0);
    assert.deepEqual(await ctx.sends(t), []);
    const [row] = await ctx.rows(t);
    const minutes = (row[kind.dueField] - Date.now()) / 60_000;
    assert.ok(row.status === "ACTIVE" && minutes > 28 && minutes <= 30, `due again in ${minutes} minutes`);
  }
  async function thenSentOnce(ctx, t) {
    await ctx.makeDue(t);
    await ctx.tick(kind);
    await ctx.check(t, ["sent"]);
    await ctx.later(t, ["sent"]);
  }

  for (const status of [429, 401, 403]) {
    test(`${k}: a ${status}: nothing kept, then sent once`, async (ctx) => {
      const t = await ctx.seed(kind);
      ctx.vendor.status = () => status;
      const io = await ctx.start();
      await ctx.tick(kind);
      await triedLater(ctx, t, 1);
      await waitFor("the reservation to be given back", () => ctx.billing.released.length === 1);
      ctx.vendor.status = () => 200;
      if (status === 401) {
        // Our key is refused: for a while nobody is tried, and nothing reserved (CAL-188).
        const asked = ctx.billing.asked.length;
        await ctx.makeDue(t);
        await ctx.tick(kind);
        assert.equal(ctx.asked(t.emails[0]), 1, "tried while our key is refused");
        assert.equal(ctx.billing.asked.length, asked, "reserved while our key is refused");
        await io.kill();
        await ctx.start();
      }
      await thenSentOnce(ctx, t);
    });
  }

  test(`${k}: a refused connection: nothing kept, then sent once`, async (ctx) => {
    const t = await ctx.seed(kind);
    const io = await ctx.start();
    await ctx.vendor.down();
    await ctx.tick(kind);
    await ctx.vendor.up();
    await triedLater(ctx, t, 0);
    await io.kill(); // the pause of a minute ends with it (CAL-188)
    await ctx.start();
    await thenSentOnce(ctx, t);
  });

  test(`${k}: our Resend key can't be read: nothing kept, then sent once`, async (ctx) => {
    const t = await ctx.seed(kind);
    const io = await ctx.start({ RESEND_API_KEY: "" });
    await ctx.tick(kind);
    await triedLater(ctx, t, 0);
    await io.kill();
    await ctx.start();
    await thenSentOnce(ctx, t);
  });

  test(`${k}: a 422: refused for good, unit back, not asked again`, async (ctx) => {
    const t = await ctx.seed(kind);
    ctx.vendor.status = () => 422;
    await ctx.start();
    await ctx.tick(kind);
    ctx.vendor.status = () => 200;
    await ctx.check(t, ["refused"]);
    await ctx.later(t, ["refused"]);
    assert.equal(ctx.asked(t.emails[0]), 1);
  });

  // ===================================================================
  // 5. Refused between the job and the send (criterion 6)
  // ===================================================================

  const CHANGES = {
    "the allowance is used up": (ctx, t) =>
      ctx.db.plan.update({ where: { id: t.planId }, data: { maxEmailsPerMonth: 0 } }),
    "the address opts out": (ctx, t) => ctx.optOut(t.emails[0], t.orgId),
    "the address opts out of everything": (ctx, t) => ctx.optOut(t.emails[0], null),
    "the organisation is suspended": (ctx, t) =>
      ctx.db.organization.update({ where: { id: t.orgId }, data: { status: "SUSPENDED" } }),
    "the recipient replies": (ctx, t) =>
      ctx.db[kind.recipients].updateMany({ where: { sequenceId: t.sequence.id }, data: { status: "REPLIED", [kind.dueField]: null } }),
    "the sequence is paused": (ctx, t) =>
      ctx.db[kind.sequences].update({ where: { id: t.sequence.id }, data: { status: "PAUSED" } }),
    "the sequence is deleted": (ctx, t) =>
      ctx.db[kind.sequences].update({ where: { id: t.sequence.id }, data: { deletedAt: new Date() } }),
    "the organisation is closed": (ctx, t) =>
      ctx.db.organization.update({ where: { id: t.orgId }, data: { gdprDeletedAt: new Date() } }),
  };
  for (const [what, change] of Object.entries(CHANGES)) {
    test(`${k}: ${what} between the job and the send`, async (ctx) => {
      const t = await ctx.seed(kind);
      const io = await ctx.start({ REPEAT_HOLD: "before-claim:1" });
      await ctx.addTick(kind);
      await io.reached();
      await change(ctx, t);
      io.release();
      await ctx.idle();
      await ctx.check(t, ["none"]);
      assert.equal(ctx.vendor.requests.length, 0);
    });
  }

  test(`${k}: switched off while a send was under way, then restarted`, async (ctx) => {
    const t = await ctx.seed(kind, { n: 3 });
    const io = await ctx.start({ REPEAT_HOLD: "before-claim:1" });
    await ctx.addTick(kind);
    await io.reached();
    await io.kill();
    await ctx.start({ COLD_EMAIL_SENDING_ENABLED: "false" });
    await ctx.settle(t);
    await ctx.check(t, ["none", "none", "none"]);
    assert.equal(ctx.vendor.requests.length, 0);
    const sequence = await ctx.db[kind.sequences].findUnique({ where: { id: t.sequence.id } });
    assert.equal(sequence.status, "PAUSED");
  });

  test(`${k}: opt-outs saved while the process was down`, async (ctx) => {
    const t = await ctx.seed(kind, { n: 3 });
    const io = await ctx.start({ REPEAT_HOLD: "before-claim:2" });
    await ctx.addTick(kind);
    await io.reached();
    await io.kill();
    await ctx.optOut(t.emails[1], t.orgId);
    await ctx.optOut(t.emails[2], null);
    await ctx.start();
    await ctx.finish(t, ["sent", "none", "none"]);
  });

  test(`${k}: an opt-out saved while a claimed send waits to be retried`, async (ctx) => {
    const t = await ctx.seed(kind);
    ctx.vendor.status = () => 429;
    const io = await ctx.start();
    await ctx.tick(kind);
    await io.kill();
    await ctx.optOut(t.emails[0], t.orgId);
    ctx.vendor.status = () => 200;
    await ctx.start();
    await ctx.makeDue(t);
    await ctx.tick(kind);
    assert.equal(ctx.asked(t.emails[0]), 1, "asked again after the opt-out");
    assert.equal(await ctx.used(t), 0);
  });

  // ===================================================================
  // 6. SIGTERM (criterion 12)
  // ===================================================================

  test(`${k}: SIGTERM with a request that never answers: unknown, the rest sent once`, async (ctx) => {
    const t = await ctx.seed(kind, { n: 3 });
    ctx.vendor.holdIf = (_e, n) => n === 1;
    const io = await ctx.start();
    await ctx.addTick(kind);
    await waitFor("the held request", () => ctx.vendor.held.length === 1);
    const end = await io.terminate();
    assert.deepEqual([end.code, end.signal], [0, null], "exit");
    assert.ok(end.ms < 25_000, `took ${end.ms} ms to exit`);
    assert.equal((await ctx.attempts(t))[0].state, "UNKNOWN", "saved as unknown before exit");
    for (const q of ["cold-send", kind.tickQueue]) {
      assert.equal(await ctx.queue(q).getActiveCount(), 0, `a ${q} job was left to stall`);
    }
    ctx.vendor.release();
    await ctx.start();
    await ctx.finish(t, ["unknown", "sent", "sent"]);
  });

  test(`${k}: SIGTERM with an answer two seconds later: it is saved as sent`, async (ctx) => {
    const t = await ctx.seed(kind, { n: 3 });
    ctx.vendor.holdIf = (_e, n) => n === 1;
    const io = await ctx.start();
    await ctx.addTick(kind);
    await waitFor("the held request", () => ctx.vendor.held.length === 1);
    const ending = io.terminate();
    await sleep(2_000);
    ctx.vendor.release();
    const end = await ending;
    assert.deepEqual([end.code, end.signal], [0, null], "exit");
    assert.ok(end.ms < 12_000, `took ${end.ms} ms to exit`);
    assert.equal((await ctx.attempts(t))[0].state, "ACCEPTED");
    await ctx.start();
    await ctx.finish(t, SENT3);
  });
}

// =====================================================================
// Cold only: one transaction for the result and the recipient.
// =====================================================================

test("cold: SIGKILL while the result and the recipient are being saved: both or neither", async (ctx) => {
  const t = await ctx.seed(COLD);
  // Lets the send's row point at the recipient, but stops the recipient moving.
  const unlock = await ctx.lockRows("ColdRecipient", t.recipients[0].id, "FOR NO KEY UPDATE");
  const io = await ctx.start();
  await ctx.addTick(COLD);
  await ctx.someoneWaits();
  await io.kill();
  await ctx.endWaiting();
  await unlock();
  assert.deepEqual(
    [(await ctx.attempts(t))[0].state, (await ctx.sends(t))[0].status, (await ctx.rows(t))[0].currentStep],
    ["CLAIMED", "QUEUED", 0],
    "a part of the result was saved",
  );
  await ctx.start();
  await ctx.finish(t, ["unknown"]);
});

/** A job as `coldSequenceTickWorker` queues it; `old` is the id from before CAL-169. */
function coldJob(ctx, t, i = 0, { old = false, ...data } = {}) {
  const recipientId = t.recipients[i].id;
  const jobId = old ? `cold-send:${recipientId}:0` : `cold-send-${recipientId}-0`;
  return ctx.queue("cold-send").add(
    "send",
    { recipientId, sequenceId: t.sequence.id, organizationId: t.orgId, stepId: t.sequence.steps[0].id, ...data },
    { jobId, removeOnComplete: true, removeOnFail: true },
  );
}

test("cold: the same step queued under the old and the new id, both claiming at once", async (ctx) => {
  const t = await ctx.seed(COLD);
  const unlock = await ctx.lockRows("UsageRecord", t.usageId);
  await ctx.start({ REPEAT_COLD_CONCURRENCY: "4" });
  await coldJob(ctx, t, 0, { old: true });
  await coldJob(ctx, t, 0);
  await ctx.someoneWaits(2);
  await unlock();
  await ctx.idle();
  await ctx.check(t, ["sent"]);
  assert.equal((await ctx.sends(t)).length, 1);
  await ctx.later(t, ["sent"]);
});

test("cold: eight people, each queued twice, over two processes", async (ctx) => {
  const t = await ctx.seed(COLD, { n: 8 });
  await ctx.db.coldRecipient.updateMany({ data: { nextSendAt: new Date(Date.now() + 3_600_000) } });
  await ctx.start({ REPEAT_COLD_CONCURRENCY: "4" });
  await ctx.start({ REPEAT_COLD_CONCURRENCY: "4" }, ctx.ports.io2);
  await Promise.all(t.recipients.flatMap((_r, i) => [coldJob(ctx, t, i, { old: true }), coldJob(ctx, t, i)]));
  await ctx.idle();
  await ctx.check(t, Array(8).fill("sent"));
  assert.equal((await ctx.sends(t)).length, 8);
});

test("cold: a job with the old id, waiting at the deploy, is sent once", async (ctx) => {
  const t = await ctx.seed(COLD);
  await coldJob(ctx, t, 0, { old: true });
  await ctx.start();
  await ctx.tick(COLD);
  await ctx.check(t, ["sent"]);
  await waitFor("the usage report to billing", () => ctx.billing.reports.length === 1);
  await ctx.later(t, ["sent"]);
});

test("cold: rows from before the claims: held, also for a queued old job; an older step's row doesn't hold", async (ctx) => {
  const t = await ctx.seed(COLD, { n: 4 });
  const old = ["QUEUED", "FAILED", "SENT", "SENT"];
  for (const [i, status] of old.entries()) {
    await ctx.db.coldSend.create({
      data: {
        sequenceId: t.sequence.id,
        recipientId: t.recipients[i].id,
        stepId: t.sequence.steps[0].id,
        organizationId: t.orgId,
        email: t.emails[i],
        subject: STEP_ONE,
        bodyHtml: BODY,
        status,
      },
    });
  }
  // The fourth moved on after its send: its second step is due.
  await ctx.db.coldRecipient.update({ where: { id: t.recipients[3].id }, data: { currentStep: 1 } });
  await coldJob(ctx, t, 0, { old: true });
  await ctx.start();
  await ctx.tick(COLD);
  await ctx.makeDue(t, t.recipients.slice(0, 3).map((r) => r.id));
  await ctx.tick(COLD);
  assert.deepEqual(t.emails.map((e) => ctx.got(t, e)), [0, 0, 0, 0]);
  assert.deepEqual(t.emails.map((e) => ctx.got(t, e, STEP_TWO)), [0, 0, 0, 1]);
  const rows = await ctx.rows(t);
  rows.slice(0, 3).forEach((r) => COLD.assertHeld(r, "old row"));
  const sends = await ctx.sends(t);
  const statusOf = (i) => sends.find((s) => s.recipientId === t.recipients[i].id && s.stepId === t.sequence.steps[0].id).status;
  assert.deepEqual([0, 1, 2].map(statusOf), ["UNKNOWN", "FAILED", "SENT"]);
  assert.equal(await ctx.used(t), 1);
});

// =====================================================================
// Outreach only: the result is saved, then the recipient moves on.
// =====================================================================

/**
 * Kills `io` after the result is committed and before the recipient is written,
 * which is a second transaction.
 */
async function killBeforeMoving(ctx, t, state) {
  const unlock = await ctx.lockRows("OutreachRecipient", t.recipients[0].id);
  const io = await ctx.start();
  await ctx.addTick(OUTREACH);
  await ctx.someoneWaits();
  await waitFor(`the attempt to be ${state}`, async () => (await ctx.attempts(t))[0]?.state === state);
  await io.kill();
  await ctx.endWaiting();
  await unlock();
  const [row] = await ctx.rows(t);
  assert.deepEqual([row.status, row.currentStep], ["ACTIVE", 0], "the recipient was written already");
}

const BETWEEN = "outreach: SIGKILL after the result is saved, before the recipient moves on";

test(`${BETWEEN}: sent`, async (ctx) => {
  const t = await ctx.seed(OUTREACH);
  await killBeforeMoving(ctx, t, "ACCEPTED");
  await ctx.start();
  await ctx.tick(OUTREACH);
  await ctx.check(t, ["sent"]);
  const [row] = await ctx.rows(t);
  assert.equal(row.lastEmailSendId, (await ctx.sends(t))[0].id);
  await ctx.later(t, ["sent"]);
});

for (const [what, status, state, outcome] of [
  ["unknown", 500, "UNKNOWN", "unknown"],
  ["refused for good", 422, "RELEASED", "refused"],
]) {
  test(`${BETWEEN}: ${what}`, async (ctx) => {
    const t = await ctx.seed(OUTREACH);
    ctx.vendor.status = () => status;
    await killBeforeMoving(ctx, t, state);
    ctx.vendor.status = () => 200;
    await ctx.start();
    await ctx.tick(OUTREACH);
    await ctx.check(t, [outcome]);
    await ctx.later(t, [outcome]);
    assert.equal(ctx.asked(t.emails[0]), 1);
  });
}

test(`${BETWEEN}: try later`, async (ctx) => {
  const t = await ctx.seed(OUTREACH);
  ctx.vendor.status = () => 429;
  await killBeforeMoving(ctx, t, "RELEASED");
  ctx.vendor.status = () => 200;
  await ctx.start();
  await ctx.tick(OUTREACH);
  await ctx.check(t, ["sent"]);
  await ctx.later(t, ["sent"]);
});

test(`${BETWEEN}: a reply arrives while the process is down`, async (ctx) => {
  const t = await ctx.seed(OUTREACH);
  await killBeforeMoving(ctx, t, "ACCEPTED");
  await ctx.db.outreachRecipient.update({ where: { id: t.recipients[0].id }, data: { status: "REPLIED", nextActionAt: null } });
  await ctx.start();
  await ctx.tick(OUTREACH);
  await ctx.makeDue(t);
  await ctx.tick(OUTREACH);
  assert.equal(ctx.vendor.requests.length, 1);
  const [row] = await ctx.rows(t);
  assert.deepEqual([row.status, row.currentStep], ["REPLIED", 0]);
});

test(`${BETWEEN}: an opt-out saved while the process is down`, async (ctx) => {
  const t = await ctx.seed(OUTREACH);
  await killBeforeMoving(ctx, t, "ACCEPTED");
  await ctx.optOut(t.emails[0], t.orgId);
  await ctx.start();
  await ctx.tick(OUTREACH);
  assert.equal(ctx.vendor.requests.length, 1);
  const [row] = await ctx.rows(t);
  assert.deepEqual([row.status, row.currentStep, row.nextActionAt], ["UNSUBSCRIBED", 0, null]);
});

test(`${BETWEEN}: no spend cap, allowance or sender is needed to move on`, async (ctx) => {
  const t = await ctx.seed(OUTREACH);
  await killBeforeMoving(ctx, t, "ACCEPTED");
  ctx.billing.answer = () => 402;
  await ctx.db.plan.update({ where: { id: t.planId }, data: { maxEmailsPerMonth: 1 } });
  await ctx.db.coldEmailSender.updateMany({ data: { status: "PAUSED" } });
  const asked = ctx.billing.asked.length;
  await ctx.start();
  await ctx.tick(OUTREACH);
  await ctx.check(t, ["sent"]);
  assert.equal(ctx.billing.asked.length, asked, "the spend cap was asked again");
});

test("outreach: two processes tick while the claim is open: one email", async (ctx) => {
  const t = await ctx.seed(OUTREACH);
  const unlock = await ctx.lockRows("UsageRecord", t.usageId);
  await ctx.start();
  await ctx.start({}, ctx.ports.io2);
  await ctx.addTick(OUTREACH);
  await ctx.someoneWaits(1);
  // The first worker is busy, so the second process takes this one.
  await ctx.addTick(OUTREACH);
  await ctx.someoneWaits(2);
  await unlock();
  await ctx.idle();
  await ctx.check(t, ["sent"]);
  assert.equal((await ctx.sends(t)).length, 1);
  await ctx.later(t, ["sent"]);
});

for (const [what, change] of [
  ["reply", (ctx, t) => ctx.db.outreachRecipient.updateMany({ where: { sequenceId: t.sequence.id }, data: { status: "REPLIED" } })],
  ["pause", (ctx, t) => ctx.db.outreachSequence.update({ where: { id: t.sequence.id }, data: { status: "PAUSED" } })],
]) {
  test(`outreach: a ${what} while the tick waits for someone else's answer: the others get nothing`, async (ctx) => {
    const t = await ctx.seed(OUTREACH, { n: 3 });
    const io = await ctx.start({ REPEAT_HOLD: "before-vendor:1" });
    await ctx.addTick(OUTREACH);
    await io.reached();
    await change(ctx, t);
    io.release();
    await ctx.idle();
    assert.equal(ctx.vendor.requests.length, 1);
    assert.equal(await ctx.used(t), 1);
  });
}

test("marketing off: old campaigns, runs and automations are stopped, and nothing is sent", async (ctx) => {
  const { orgId } = await ctx.seed(COLD, { n: 0, emails: [] });
  const campaigns = {};
  for (const status of ["DRAFT", "SENDING", "SCHEDULED", "SENT"]) {
    const c = await ctx.db.emailCampaign.create({
      data: { organizationId: orgId, name: status, status, subject: "s", htmlBody: BODY, fromName: "A", fromEmail: "a@a.test", scheduledAt: past() },
    });
    campaigns[status] = c.id;
  }
  const automation = await ctx.db.emailAutomation.create({
    data: { organizationId: orgId, name: "n", trigger: "DEAL_WON", active: true, sequence: [{ kind: "SEND_EMAIL", templateId: "x" }] },
  });
  const run = await ctx.db.emailAutomationRun.create({
    data: { organizationId: orgId, automationId: automation.id, status: "RUNNING", context: { email: "x@y.test" } },
  });
  const io = await ctx.start();
  // A sweep is counted when it starts: wait for what the first one does last.
  await waitFor("a finished sweep", async () =>
    (await ctx.db.auditLog.count({ where: { organizationId: orgId, action: "WORK_PAUSED_EMAIL_OFF" } })) >= 4);
  await io.sweptAgain();
  await ctx.idle();
  const status = async (id) => (await ctx.db.emailCampaign.findUnique({ where: { id } })).status;
  assert.deepEqual(
    [await status(campaigns.DRAFT), await status(campaigns.SENDING), await status(campaigns.SCHEDULED), await status(campaigns.SENT)],
    ["DRAFT", "PAUSED", "PAUSED", "SENT"],
  );
  assert.equal((await ctx.db.emailAutomation.findUnique({ where: { id: automation.id } })).active, false);
  assert.equal((await ctx.db.emailAutomationRun.findUnique({ where: { id: run.id } })).status, "PAUSED");
  assert.equal(await ctx.db.auditLog.count({ where: { organizationId: orgId, action: "WORK_PAUSED_EMAIL_OFF" } }), 4);
  assert.equal(ctx.vendor.requests.length, 0);
});

for (const kind of KINDS) {
  test(`${kind.name}: one person whose data looks like spam doesn't stop the others`, async (ctx) => {
    const t = await ctx.seed(kind, { n: 3 });
    const steps = kind === COLD ? ctx.db.coldSequenceStep : ctx.db.outreachStep;
    await steps.updateMany({
      where: { sequenceId: t.sequence.id },
      data: { subjectTemplate: "{{businessName}}", bodyTemplate: `<p>Hi {{businessName}}, act now?</p>${BODY}` },
    });
    await ctx.db[kind.recipients].updateMany({ where: { sequenceId: t.sequence.id }, data: { vars: { businessName: "Elm Bakery" } } });
    await ctx.db[kind.recipients].update({ where: { id: t.recipients[0].id }, data: { vars: { businessName: "Viagra Direct" } } });
    await ctx.start();
    await ctx.tick(kind);
    assert.deepEqual(t.emails.map((e) => ctx.asked(e)), [0, 1, 1]);
    assert.equal((await ctx.rows(t))[0].status, kind === COLD ? "SKIPPED" : "STOPPED");
    assert.equal((await ctx.db[kind.sequences].findUnique({ where: { id: t.sequence.id } })).status, "RUNNING");
    assert.equal(await ctx.used(t), 2);
  });
}

test("timer: unknown sends say so, only of the attempt's own organisation, within 7 days", async (ctx) => {
  const a = await ctx.seed(COLD, { n: 4 });
  const b = await ctx.seed(COLD);
  await ctx.db.coldRecipient.updateMany({ data: { nextSendAt: null } });
  const campaign = await ctx.db.emailCampaign.create({
    data: { organizationId: a.orgId, name: "c", subject: "s", htmlBody: BODY, fromName: "A", fromEmail: "a@a.test" },
  });
  const attempt = (id, claimedAt = past()) =>
    ctx.db.contactAttempt.create({
      data: { organizationId: a.orgId, channel: "EMAIL", stepKey: id, destination: "x@y.test", recipientId: id, state: "UNKNOWN", claimedAt },
    });
  const send = (id, t, i, status = "QUEUED") =>
    ctx.db.coldSend.create({
      data: {
        id, status, sequenceId: t.sequence.id, recipientId: t.recipients[i].id, stepId: t.sequence.steps[0].id,
        organizationId: t.orgId, email: t.emails[i], subject: "s", bodyHtml: BODY,
      },
    });
  await send("mine", a, 0);
  await send("sent", a, 1, "SENT");
  await send("old", a, 2);
  await send("no-attempt", a, 3);
  await send("foreign", b, 0);
  await ctx.db.emailSend.create({ data: { id: "campaign", campaignId: campaign.id, organizationId: a.orgId, email: "x@y.test" } });
  for (const id of ["mine", "sent", "foreign", "campaign"]) await attempt(id);
  await attempt("old", past(8 * 86_400_000));

  const io = await ctx.start();
  const statuses = async (t) => Object.fromEntries((await ctx.sends(t)).map((s) => [s.id, s.status]));
  // A sweep is counted when it starts, and the first can be slow. EmailSend is marked last.
  await waitFor("a finished sweep", async () => (await ctx.db.emailSend.findUnique({ where: { id: "campaign" } })).status === "UNKNOWN");
  await io.sweptAgain();
  assert.deepEqual(await statuses(a), { mine: "UNKNOWN", sent: "SENT", old: "QUEUED", "no-attempt": "QUEUED" });
  assert.deepEqual(await statuses(b), { foreign: "QUEUED" });
  assert.equal((await ctx.db.emailSend.findUnique({ where: { id: "campaign" } })).status, "UNKNOWN");
});

test("outreach: two rows with one address get one email, and both move on", async (ctx) => {
  const email = "twice@prospect.test";
  const t = await ctx.seed(OUTREACH, { emails: [email, email] });
  await ctx.start();
  await ctx.tick(OUTREACH);
  assert.equal(ctx.got(t, email), 1);
  assert.equal(await ctx.used(t), 1);
  assert.deepEqual((await ctx.rows(t)).map((r) => r.currentStep), [1, 1]);
});

test("outreach: rows from before the claims: UNKNOWN, nothing sent", async (ctx) => {
  const t = await ctx.seed(OUTREACH, { n: 3 });
  const shadow = await ctx.db.coldSequence.create({
    data: {
      id: `osh_${t.sequence.id}`,
      organizationId: t.orgId,
      name: "__outreach_shadow__",
      personaFromName: "Alex",
      status: "RUNNING",
    },
  });
  const step = await ctx.db.coldSequenceStep.create({
    data: { sequenceId: shadow.id, order: 0, subjectTemplate: STEP_ONE, bodyTemplate: BODY },
  });
  for (const [i, status] of ["QUEUED", "FAILED", "SENT"].entries()) {
    const recipient = await ctx.db.coldRecipient.create({
      data: { sequenceId: shadow.id, organizationId: t.orgId, email: t.emails[i], status: "ACTIVE" },
    });
    await ctx.db.coldSend.create({
      data: {
        sequenceId: shadow.id,
        recipientId: recipient.id,
        stepId: step.id,
        organizationId: t.orgId,
        email: t.emails[i],
        subject: STEP_ONE,
        bodyHtml: BODY,
        status,
      },
    });
  }
  await ctx.start();
  await ctx.tick(OUTREACH);
  (await ctx.rows(t)).forEach((r) => OUTREACH.assertHeld(r, "old row"));
  await ctx.makeDue(t);
  await ctx.tick(OUTREACH);
  assert.equal(ctx.vendor.requests.length, 0);
  const sends = await ctx.sends(t);
  assert.deepEqual(t.emails.map((e) => sends.find((s) => s.email === e).status), ["UNKNOWN", "FAILED", "SENT"]);
  assert.equal(await ctx.used(t), 0);
});

// =====================================================================
// What the pages read, and other organisations (criteria 13, 14 for cold)
// =====================================================================

test("pages: the cold recipients list says when an unknown send was made, to its owner only", async (ctx) => {
  const a = await ctx.seed(COLD, { n: 3 });
  const b = await ctx.seed(COLD, { emails: [a.emails[0]] });
  await ctx.db.coldRecipient.updateMany({
    where: { organizationId: b.orgId },
    data: { nextSendAt: new Date(Date.now() + 3_600_000) },
  });
  // The first gets no clear answer, the second is killed before it is asked for.
  ctx.vendor.status = (e) => (e.to === a.emails[0] ? 500 : 200);
  const io = await ctx.start({ REPEAT_HOLD: "before-vendor:2" });
  await ctx.addTick(COLD);
  await io.reached();
  await io.kill();
  await ctx.start();
  await ctx.settle(a);
  await ctx.check(a, ["unknown", "missed", "sent"]);

  const path = `/api/cold-email/sequences/${a.sequence.id}/recipients`;
  const own = await ctx.api(a, path);
  assert.equal(own.status, 200);
  const sends = await ctx.sends(a);
  const at = (i) => own.body.items.find((r) => r.id === a.recipients[i].id).unknownSendAt;
  const made = (i) => sends.find((s) => s.recipientId === a.recipients[i].id).createdAt.toISOString();
  assert.deepEqual([at(0), at(1), at(2)], [made(0), made(1), null]);

  assert.equal((await ctx.api(b, path)).status, 404, "B read A's recipients");
  const theirs = await ctx.api(b, `/api/cold-email/sequences/${b.sequence.id}/recipients`);
  assert.deepEqual(theirs.body.items.map((r) => [r.id, r.unknownSendAt]), [[b.recipients[0].id, null]]);
});

test("cold: another organisation's id in a job or an opt-out changes nothing of A's", async (ctx) => {
  const shared = "shared@prospect.test";
  const a = await ctx.seed(COLD, { emails: [shared] });
  const b = await ctx.seed(COLD, { emails: [shared] });
  await ctx.db.coldRecipient.updateMany({ data: { nextSendAt: new Date(Date.now() + 3_600_000) } });
  await ctx.start();
  const state = async () => [await ctx.rows(a), await ctx.attempts(a), await ctx.sends(a), await ctx.used(a)];
  const before = await state();
  // B's organisation for A's recipient, and A's step for B's recipient.
  await coldJob(ctx, a, 0, { organizationId: b.orgId });
  await ctx.idle();
  await coldJob(ctx, b, 0, { stepId: a.sequence.steps[0].id, sequenceId: a.sequence.id });
  await ctx.idle();
  assert.deepEqual(await state(), before);
  assert.equal(ctx.vendor.requests.length, 0);

  await ctx.optOut(shared, b.orgId);
  await ctx.makeDue(a);
  await ctx.makeDue(b);
  await ctx.tick(COLD);
  assert.equal(ctx.asked(shared), 1);
  assert.equal(ctx.got(a, shared), 1);
  assert.deepEqual([await ctx.used(a), await ctx.used(b)], [1, 0]);
});

test("outreach: A's unknown email neither holds nor stops B for the same address", async (ctx) => {
  const shared = "shared@prospect.test";
  const a = await ctx.seed(OUTREACH, { emails: [shared] });
  ctx.vendor.status = () => 500;
  await ctx.start();
  await ctx.tick(OUTREACH);
  ctx.vendor.status = () => 200;
  const before = [await ctx.rows(a), await ctx.attempts(a), await ctx.sends(a), await ctx.used(a)];
  await ctx.optOut(shared, a.orgId);
  const b = await ctx.seed(OUTREACH, { emails: [shared] });
  await ctx.tick(OUTREACH);
  assert.equal(ctx.asked(shared), 2, "one request for each organisation");
  await ctx.check(b, ["sent"]);
  assert.deepEqual([await ctx.rows(a), await ctx.attempts(a), await ctx.sends(a), await ctx.used(a)], before);
});

// =====================================================================
// Marketing campaigns (CAL-169 PR 3). The switch is on in these processes only.
// =====================================================================

const CAMPAIGNS = "email-campaign-dispatch";

const CAMPAIGN = {
  name: "campaign",
  /** One list with these people, and a draft campaign from the organisation's own domain. */
  async seed(ctx, orgId, emails) {
    const sender = await ctx.db.coldEmailSender.findFirst({ where: { domain: { organizationId: orgId } } });
    const list = await ctx.db.emailRecipientList.create({ data: { organizationId: orgId, name: "everyone" } });
    await ctx.db.emailRecipientListMember.createMany({
      data: emails.map((email) => ({ listId: list.id, email, source: "CSV_IMPORT" })),
    });
    const campaign = await ctx.db.emailCampaign.create({
      data: {
        organizationId: orgId,
        name: "news",
        subject: STEP_ONE,
        htmlBody: BODY,
        fromName: "Alex",
        fromEmail: sender.fromEmail,
        recipientLists: { create: { listId: list.id } },
      },
    });
    return { sequence: campaign, recipients: [], listId: list.id };
  },
};

/** `n` addresses in the order the campaign takes them. */
const people = (n) => {
  const id = randomUUID().slice(0, 8);
  return Array.from({ length: n }, (_v, i) => `p${String(i + 1).padStart(3, "0")}-${id}@prospect.test`);
};

/** `[[100, "sent"], [50, "missed"]]` → one outcome a person. */
const spans = (...parts) => parts.flatMap(([n, outcome]) => Array(n).fill(outcome));

/** Adds the campaign's helpers to a case. */
function campaigns(ctx) {
  const { db } = ctx;
  const seed = async (n = 250, options = {}) => {
    const emails = people(n);
    const t = await ctx.seed(CAMPAIGN, { emails, ...options });
    const link = await db.emailCampaignList.findFirst({ where: { campaignId: t.sequence.id } });
    return { ...t, id: t.sequence.id, listId: link.listId };
  };
  const start = (env = {}, port) => ctx.start({ REPEAT_CAMPAIGNS: "1", ...env }, port);
  const call = (t, action, body) => ctx.api(t, `/api/email-marketing/campaigns/${t.id}/${action}`, { method: "POST", body });
  const act = async (t, action, body) => {
    const res = await call(t, action, body);
    assert.equal(res.status, 200, `${action}: ${res.status} ${JSON.stringify(res.body)}`);
    return res.body;
  };
  const row = (t) => db.emailCampaign.findUnique({ where: { id: t.id } });
  const status = async (t) => (await row(t)).status;
  const hasStatus = (t, wanted) => waitFor(`the campaign to be ${wanted}`, async () => (await status(t)) === wanted);
  const jobs = async (states = ["active", "waiting", "prioritized", "delayed"]) => ctx.queue(CAMPAIGNS).getJobs(states);
  /** No campaign job waits or runs, also none left behind by a killed process. */
  const idle = (states) => waitFor("no campaign job", async () => (await jobs(states)).length === 0);
  /** A job as the routes queue it. */
  const queue = (t, data = {}, options = {}) => {
    const run = Date.now();
    const full = { campaignId: t.id, organizationId: t.orgId, run, ...data };
    return ctx.queue(CAMPAIGNS).add("dispatch", full, {
      jobId: `dispatch-${full.campaignId}-${full.run ?? `old${run}`}`,
      attempts: 3,
      backoff: { type: "fixed", delay: 300 },
      removeOnComplete: true,
      removeOnFail: true,
      ...options,
    });
  };
  const sends = (t) => db.emailSend.findMany({ where: { campaignId: t.id } });
  /** As two minutes later, for the timer. */
  const age = (t) =>
    db.$executeRaw`UPDATE "EmailCampaign" SET "updatedAt" = "updatedAt" - interval '2 minutes' WHERE "id" = ${t.id}`;
  /** Claims a dead process left are unknown, and their rows say so. */
  const expire = async (t) => {
    await ctx.ageClaims(t);
    await ctx.noOpenClaim(t);
    await waitFor("no row left QUEUED", async () => (await sends(t)).every((s) => s.status !== "QUEUED"));
  };
  const RUNNING = ["active", "waiting", "prioritized"];
  /** The job ran again after a restart, waits for what is under way, and then finishes or gives up. */
  const settle = async (t) => {
    await idle(RUNNING);
    await expire(t);
    await idle();
  };
  /** Its job is gone: the timer pauses the campaign and starts nothing. */
  const pausedByTimer = async (t) => {
    const asked = ctx.vendor.calls.length;
    await age(t);
    await hasStatus(t, "PAUSED");
    await sleep(500);
    assert.equal(ctx.vendor.calls.length, asked, "the timer sent");
    assert.deepEqual(await jobs(), [], "the timer queued");
  };

  /**
   * Every person's outcome (as `ctx.check`, and "none" also for a claim given
   * back), one row each, units for accepted and unknown only, and the campaign
   * SENT or PAUSED.
   */
  const check = async (t, expected, { campaign = "SENT", usedBefore = 0 } = {}) => {
    assert.equal(expected.length, t.emails.length, "one expected outcome a person");
    const attempts = await ctx.attempts(t);
    const rows = await sends(t);
    ctx.assertNobodyTwice();
    const got = {};
    for (const r of ctx.vendor.requests) {
      if (r.from.includes(t.from) && !REFUSALS.includes(r.code)) got[r.to] = (got[r.to] ?? 0) + 1;
    }
    const by = (list, key) => list.reduce((m, x) => m.set(key(x), [...(m.get(key(x)) ?? []), x]), new Map());
    const rowsOf = by(rows, (r) => r.email);
    const attemptsOf = by(attempts, (a) => a.destination);
    const wrong = [];
    for (const [i, outcome] of expected.entries()) {
      const email = t.emails[i].toLowerCase();
      const state = { sent: "ACCEPTED", unknown: "UNKNOWN", missed: "UNKNOWN", refused: "RELEASED" }[outcome];
      const rowStatus = { sent: "SENT", unknown: "UNKNOWN", missed: "UNKNOWN", refused: "FAILED" }[outcome];
      const own = (attemptsOf.get(email) ?? []).map((a) => a.state);
      const seen = {
        emails: got[t.emails[i]] ?? got[email] ?? 0,
        claim: outcome === "none" ? own.filter((s) => s !== "RELEASED").join() : own.join(),
        row: (rowsOf.get(email) ?? []).map((r) => r.status).join(),
      };
      const want = {
        emails: outcome === "sent" || outcome === "unknown" ? 1 : 0,
        claim: state ?? "",
        row: rowStatus ?? "",
      };
      if (JSON.stringify(seen) !== JSON.stringify(want)) wrong.push({ person: i + 1, outcome, seen });
    }
    assert.equal(wrong.length, 0, `${wrong.length} people are wrong, first: ${JSON.stringify(wrong.slice(0, 3))}`);
    const accepted = attempts.filter((a) => a.state === "ACCEPTED").length;
    const counted = accepted + attempts.filter((a) => a.state === "UNKNOWN").length;
    assert.equal(await ctx.used(t), usedBefore + counted, "emailsSent and accepted plus unknown attempts");
    assert.equal(attempts.reduce((n, a) => n + a.units, 0), counted, "units on the attempts");
    const now = await row(t);
    assert.equal(now.status, campaign, "campaign status");
    assert.equal(now.totalSent, accepted, "totalSent");
    if (campaign === "SENT") assert.equal(now.totalRecipients, rows.length, "totalRecipients and rows");
  };

  /** Holds every write of `table` that matches `when` until the returned function is called. */
  const holdWrites = async (table, event, when) => {
    assert.match(table, /^[A-Za-z]+$/);
    await db.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION hold_write() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF ${when} THEN PERFORM pg_advisory_xact_lock(169); END IF;
        RETURN NEW;
      END $$`);
    await db.$executeRawUnsafe(`CREATE TRIGGER hold_write BEFORE ${event} ON "${table}" FOR EACH ROW EXECUTE FUNCTION hold_write()`);
    return ctx.lockWith((tx) => tx.$queryRawUnsafe("SELECT pg_advisory_xact_lock(169)::text"));
  };
  /** Holds the job between its look at the lists and its claim: it reads the contacts there. */
  const holdBeforeClaim = () => ctx.lockWith((tx) => tx.$executeRawUnsafe('LOCK TABLE "Contact" IN ACCESS EXCLUSIVE MODE'));

  /** Holds the answer to the Nth request, and waits for that request. */
  const holdAnswer = (n) => {
    ctx.vendor.holdIf = (_e, call) => call === n;
    return () => waitFor(`request ${n}`, () => ctx.vendor.held.length === 1);
  };

  return {
    seed, start, call, act, row, status, hasStatus, jobs, idle, queue, sends, age, expire, settle,
    pausedByTimer, check, holdWrites, holdBeforeClaim, holdAnswer,
  };
}

const campaignTest = (name, run) => test(`campaign: ${name}`, (ctx) => run(ctx, campaigns(ctx)));
campaignTest.knownFailure = (name, run) => test.knownFailure(`campaign: ${name}`, (ctx) => run(ctx, campaigns(ctx)));

const ALL = spans([250, "sent"]);
const secondChunk = (outcome) => spans([100, "sent"], [100, outcome], [50, "sent"]);

// ---- SIGKILL at each point (criteria 1, 2, 3, 10) -----------------------

/** Kills `io` where `hold` stops it, restarts, and waits for the job to run again. */
async function killAndRestart(ctx, c, t, io, unlock) {
  await io.kill();
  await ctx.endWaiting();
  await unlock?.();
  ctx.vendor.release();
  await c.start();
  await c.settle(t);
}

campaignTest("sent in chunks of 100, one request each, then SENT", async (ctx, c) => {
  const t = await c.seed();
  await c.start();
  await c.act(t, "send");
  await c.hasStatus(t, "SENT");
  await c.idle();
  assert.deepEqual(ctx.vendor.calls.map((x) => x.length), [100, 100, 50]);
  await c.check(t, ALL);
});

campaignTest("SIGKILL before the first claim", async (ctx, c) => {
  const t = await c.seed();
  const unlock = await c.holdBeforeClaim();
  const io = await c.start();
  await c.act(t, "send");
  await ctx.someoneWaits();
  await killAndRestart(ctx, c, t, io, unlock);
  await c.check(t, ALL);
});

campaignTest("SIGKILL between two chunks", async (ctx, c) => {
  const t = await c.seed();
  const held = c.holdAnswer(1);
  const io = await c.start();
  await c.act(t, "send");
  await held();
  const unlock = await c.holdBeforeClaim();
  ctx.vendor.release();
  await ctx.someoneWaits();
  assert.equal((await c.sends(t)).filter((s) => s.status === "SENT").length, 100);
  await killAndRestart(ctx, c, t, io, unlock);
  await c.check(t, ALL);
});

campaignTest("SIGKILL while a chunk's claim is open, before the charge", async (ctx, c) => {
  const t = await c.seed();
  const held = c.holdAnswer(1);
  const io = await c.start();
  await c.act(t, "send");
  await held();
  const unlock = await ctx.lockRows("UsageRecord", t.usageId);
  ctx.vendor.release();
  await ctx.someoneWaits();
  assert.equal(ctx.vendor.calls.length, 1, "asked before the claim committed");
  await killAndRestart(ctx, c, t, io, unlock);
  await c.check(t, ALL);
});

campaignTest("SIGKILL after a chunk's charge, before the claim commits: no unit is kept", async (ctx, c) => {
  const t = await c.seed();
  const unlock = await c.holdWrites("EmailSend", "INSERT", `NEW.email = '${t.emails[149]}'`);
  const io = await c.start();
  await c.act(t, "send");
  await ctx.someoneWaits();
  await io.kill();
  await ctx.endWaiting();
  await unlock();
  assert.deepEqual(
    [(await ctx.attempts(t)).length, (await c.sends(t)).length, await ctx.used(t)],
    [100, 100, 100],
    "a part of the second claim was kept",
  );
  await c.start();
  await c.settle(t);
  await c.check(t, ALL);
});

for (const [what, hold, outcome] of [
  ["before the request", "before-vendor:2", "missed"],
  ["after the answer, before it is saved", "after-answer:2", "unknown"],
]) {
  campaignTest(`SIGKILL ${what}`, async (ctx, c) => {
    const t = await c.seed();
    const io = await c.start({ REPEAT_HOLD: hold });
    await c.act(t, "send");
    await io.reached();
    await killAndRestart(ctx, c, t, io);
    await c.check(t, secondChunk(outcome));
  });
}

campaignTest("SIGKILL while Resend holds a batch", async (ctx, c) => {
  const t = await c.seed();
  const held = c.holdAnswer(2);
  const io = await c.start();
  await c.act(t, "send");
  await held();
  await killAndRestart(ctx, c, t, io);
  await c.check(t, secondChunk("unknown"));
});

campaignTest("SIGKILL halfway through saving a chunk's 100 results", async (ctx, c) => {
  const t = await c.seed();
  const unlock = await c.holdWrites("EmailSend", "UPDATE", `NEW.status = 'SENT' AND NEW.email = '${t.emails[149]}'`);
  const io = await c.start();
  await c.act(t, "send");
  await ctx.someoneWaits();
  assert.equal((await c.sends(t)).filter((s) => s.status === "SENT").length, 149);
  await killAndRestart(ctx, c, t, io, unlock);
  await c.check(t, spans([149, "sent"], [51, "unknown"], [50, "sent"]));
});

campaignTest("SIGKILL after the last chunk, before SENT", async (ctx, c) => {
  const t = await c.seed();
  const unlock = await c.holdWrites("EmailCampaign", "UPDATE", `NEW.status = 'SENT'`);
  const io = await c.start();
  await c.act(t, "send");
  await ctx.someoneWaits();
  assert.equal(await c.status(t), "SENDING");
  await killAndRestart(ctx, c, t, io, unlock);
  await c.check(t, ALL);
});

campaignTest("killed twice: the job gives up, the timer pauses, and a resume mails only the rest", async (ctx, c) => {
  const t = await c.seed();
  const first = await c.start({ REPEAT_HOLD: "before-vendor:2" });
  await c.act(t, "send");
  await first.reached();
  await first.kill();
  const second = await c.start({ REPEAT_HOLD: "after-answer:1" });
  await second.reached();
  await second.kill();
  await c.start();
  await c.idle();
  await c.expire(t);
  await c.pausedByTimer(t);
  await c.act(t, "resume");
  await c.hasStatus(t, "SENT");
  await c.check(t, spans([100, "sent"], [100, "missed"], [50, "unknown"]));
});

campaignTest("SIGKILL, then Redis is emptied: PAUSED, and a resume mails only the rest", async (ctx, c) => {
  const t = await c.seed();
  const io = await c.start({ REPEAT_HOLD: "before-vendor:2" });
  await c.act(t, "send");
  await io.reached();
  await io.kill();
  await ctx.redis.flushdb();
  await c.start();
  await c.expire(t);
  await c.pausedByTimer(t);
  await c.check(t, spans([100, "sent"], [100, "missed"], [50, "none"]), { campaign: "PAUSED" });
  await c.act(t, "resume");
  await c.hasStatus(t, "SENT");
  await c.check(t, secondChunk("missed"));
});

// ---- A write that fails after the send ----------------------------------

async function failSaving(ctx, when, times) {
  await ctx.db.$executeRawUnsafe(`CREATE SEQUENCE injected_failures`);
  await ctx.db.$executeRawUnsafe(`CREATE FUNCTION inject_failure() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF ${when} THEN
        IF nextval('injected_failures') <= ${times} THEN RAISE EXCEPTION 'injected'; END IF;
      END IF;
      RETURN NEW;
    END $$`);
  await ctx.db.$executeRawUnsafe(
    `CREATE TRIGGER inject_failure BEFORE UPDATE ON "EmailSend" FOR EACH ROW EXECUTE FUNCTION inject_failure()`,
  );
}

campaignTest("saving one result fails twice, then works", async (ctx, c) => {
  const t = await c.seed(150);
  await failSaving(ctx, `NEW.status = 'SENT' AND NEW.email = '${t.emails[49]}'`, 2);
  await c.start();
  await c.act(t, "send");
  await c.hasStatus(t, "SENT");
  await c.idle();
  await c.check(t, spans([150, "sent"]));
});

campaignTest("saving one result always fails: the others are saved, that one ends unknown", async (ctx, c) => {
  const t = await c.seed(150);
  await failSaving(ctx, `NEW.status = 'SENT' AND NEW.email = '${t.emails[49]}'`, 1_000_000);
  await c.start();
  await c.act(t, "send");
  await waitFor("all but one to be saved", async () => (await c.sends(t)).filter((s) => s.status === "SENT").length === 149);
  await sleep(1_500);
  assert.equal(await c.status(t), "SENDING", "finished with an email under way");
  assert.equal((await ctx.attempts(t)).filter((a) => a.state === "CLAIMED").length, 1);
  await c.expire(t);
  await c.hasStatus(t, "SENT");
  await c.idle();
  await c.check(t, spans([49, "sent"], [1, "unknown"], [100, "sent"]));
  assert.equal(ctx.vendor.calls.length, 2);
});

// ---- What Resend answers (criteria 3, 5) --------------------------------

for (const [what, { code, outcome, env }] of Object.entries({
  "a 500": { code: 500, outcome: "unknown" },
  "a 503": { code: 503, outcome: "unknown" },
  "a cut connection": { code: "cut", outcome: "unknown" },
  "a 2xx without a list": { code: "noid", outcome: "unknown" },
  "a 2xx with one id too few": { code: "short", outcome: "unknown" },
  "no answer within the time limit": { outcome: "unknown", env: { REPEAT_VENDOR_TIMEOUT_MS: "800" } },
})) {
  campaignTest(`${what} for one chunk: asked once, the others are sent`, async (ctx, c) => {
    const t = await c.seed();
    if (code) ctx.vendor.status = (e) => (e.call === 2 ? code : 200);
    else ctx.vendor.holdIf = (_e, n) => n === 2;
    await c.start(env);
    await c.act(t, "send");
    await c.hasStatus(t, "SENT");
    await c.idle();
    await c.check(t, secondChunk(outcome));
    assert.equal(ctx.vendor.calls.length, 3);
  });
}

campaignTest("a bad address: only that person is refused (CAL-190)", async (ctx, c) => {
  const t = await c.seed(250);
  const bad = t.emails[136];
  // Longer than is read: the query that cuts contacts runs on the real database.
  await ctx.db.contact.create({ data: { organizationId: t.orgId, email: t.emails[0], businessName: "x".repeat(2_000_000), phone: "" } });
  ctx.vendor.status = (e) => (e.all.some((m) => m.to === bad) ? 422 : 200);
  await c.start();
  await c.act(t, "send");
  await c.hasStatus(t, "SENT");
  await c.idle();
  await c.check(t, spans([136, "sent"], [1, "refused"], [113, "sent"]));
  assert.ok(ctx.vendor.calls.length < 20, `${ctx.vendor.calls.length} requests`);
});

campaignTest("a list with one id missing: only that person is unknown", async (ctx, c) => {
  const t = await c.seed(150);
  ctx.vendor.status = (e) => (e.call === 2 ? "hole" : 200);
  await c.start();
  await c.act(t, "send");
  await c.hasStatus(t, "SENT");
  await c.idle();
  await c.check(t, spans([100, "sent"], [1, "unknown"], [49, "sent"]));
});

for (const code of [429, 401, 403]) {
  campaignTest(`a ${code} for one chunk: nothing kept, the job is tried again, each mailed once`, async (ctx, c) => {
    const t = await c.seed();
    ctx.vendor.status = (e) => (e.call === 2 ? code : 200);
    await c.start();
    await c.act(t, "send");
    await c.hasStatus(t, "SENT");
    await c.idle();
    await c.check(t, ALL);
    assert.equal(ctx.vendor.calls.length, 4);
  });
}

campaignTest("a 429 that lasts: three tries, PAUSED with nothing held or charged, sent on resume", async (ctx, c) => {
  const t = await c.seed(150);
  ctx.vendor.status = () => 429;
  await c.start();
  await c.act(t, "send");
  await c.idle();
  assert.equal(ctx.vendor.calls.length, 3, "requests");
  await c.pausedByTimer(t);
  await c.check(t, spans([150, "none"]), { campaign: "PAUSED" });
  assert.deepEqual(await c.sends(t), []);
  ctx.vendor.status = () => 200;
  await c.act(t, "resume");
  await c.hasStatus(t, "SENT");
  await c.check(t, spans([150, "sent"]));
});

campaignTest("a refused connection: nothing kept, then each mailed once", async (ctx, c) => {
  const t = await c.seed(150);
  await c.start({ REPEAT_RETRY_MS: "1500" });
  await ctx.vendor.down();
  await c.act(t, "send");
  await waitFor("the first try to fail", async () => (await c.jobs(["delayed"])).length === 1);
  assert.deepEqual([(await c.sends(t)).length, await ctx.used(t)], [0, 0]);
  await ctx.vendor.up();
  await c.hasStatus(t, "SENT");
  await c.idle();
  await c.check(t, spans([150, "sent"]));
});

// ---- Two at once, pause and resume (criterion 4) ------------------------

for (const action of ["send", "resume"]) {
  campaignTest(`two ${action}s at once: one is refused, one email each`, async (ctx, c) => {
    const t = await c.seed(150);
    if (action === "resume") await ctx.db.emailCampaign.update({ where: { id: t.id }, data: { status: "PAUSED" } });
    await c.start();
    const both = await Promise.all([c.call(t, action), c.call(t, action)]);
    assert.deepEqual(both.map((r) => r.status).sort(), [200, 409]);
    await c.hasStatus(t, "SENT");
    await c.idle();
    await c.check(t, spans([150, "sent"]));
    assert.equal(ctx.vendor.calls.length, 2);
  });
}

campaignTest("two jobs of one campaign claim at once: one email each", async (ctx, c) => {
  const t = await c.seed(150);
  await ctx.db.emailCampaign.update({ where: { id: t.id }, data: { status: "SENDING" } });
  const unlock = await ctx.lockRows("UsageRecord", t.usageId);
  await c.start();
  await c.queue(t, { run: Date.now() });
  await c.queue(t, { run: Date.now() + 1 });
  await ctx.someoneWaits(2);
  await unlock();
  await c.hasStatus(t, "SENT");
  await c.idle();
  await c.check(t, spans([150, "sent"]));
});

/** Run 1 waits for the answer to its first batch while the campaign is paused and resumed. */
async function pauseAndResumeDuringRequest(ctx, c, t, alsoHold = 0) {
  ctx.vendor.holdIf = (_e, n) => n === 1 || n === alsoHold;
  await c.start();
  await c.act(t, "send");
  await waitFor("the first request", () => ctx.vendor.held.length === 1);
  await c.act(t, "pause");
  await c.act(t, "resume");
}

campaignTest("pause then resume while a request is out: one email each", async (ctx, c) => {
  const t = await c.seed();
  await pauseAndResumeDuringRequest(ctx, c, t);
  await waitFor("the new run to mail the rest", async () => (await c.sends(t)).filter((s) => s.status === "SENT").length === 150);
  await sleep(1_500);
  assert.equal(await c.status(t), "SENDING", "finished with a request out");
  ctx.vendor.release();
  await c.hasStatus(t, "SENT");
  await c.idle();
  await c.check(t, ALL);
});

campaignTest("the held request is refused after the new run mailed the rest: they are mailed too", async (ctx, c) => {
  const t = await c.seed();
  await pauseAndResumeDuringRequest(ctx, c, t);
  await waitFor("the new run to mail the rest", async () => (await c.sends(t)).filter((s) => s.status === "SENT").length === 150);
  ctx.vendor.status = (e) => (e.call === 1 ? 429 : 200);
  ctx.vendor.releaseOne();
  await c.hasStatus(t, "SENT");
  await c.idle();
  await c.check(t, ALL);
});

campaignTest("the held request is refused while the new run is still sending: nobody is left out", async (ctx, c) => {
  const t = await c.seed();
  // Holds run 1's first batch and run 2's last one (the third request).
  await pauseAndResumeDuringRequest(ctx, c, t, 3);
  await waitFor("the new run's last batch", () => ctx.vendor.held.length === 2);
  ctx.vendor.status = () => 429;
  ctx.vendor.releaseOne(0);
  await waitFor("the refused rows to go", async () => (await c.sends(t)).length === 150);
  ctx.vendor.status = () => 200;
  ctx.vendor.release();
  await c.hasStatus(t, "SENT");
  await c.idle();
  await c.check(t, ALL);
});

// ---- Schedules ----------------------------------------------------------

const inSeconds = (s) => new Date(Date.now() + s * 1_000).toISOString();

campaignTest("a schedule sends once when its date comes, not before", async (ctx, c) => {
  const t = await c.seed(150);
  await c.start();
  const at = inSeconds(3);
  await c.act(t, "schedule", { scheduledAt: at });
  await c.age(t);
  await sleep(1_000);
  assert.deepEqual([ctx.vendor.calls.length, await c.status(t)], [0, "SCHEDULED"], "before the date");
  await c.hasStatus(t, "SENT");
  assert.ok(Date.now() >= Date.parse(at), "sent early");
  await c.idle();
  await c.check(t, spans([150, "sent"]));
});

campaignTest("send now on a scheduled campaign: the date's job does nothing", async (ctx, c) => {
  const t = await c.seed(150);
  await c.start();
  await c.act(t, "schedule", { scheduledAt: inSeconds(3) });
  await c.act(t, "send");
  await c.hasStatus(t, "SENT");
  await c.idle();
  assert.equal((await c.row(t)).scheduledAt, null);
  await c.check(t, spans([150, "sent"]));
  assert.equal(ctx.vendor.calls.length, 2);
});

campaignTest("a date moved later: the earlier job does nothing", async (ctx, c) => {
  const t = await c.seed(150);
  await c.start();
  await c.act(t, "schedule", { scheduledAt: inSeconds(2) });
  await c.act(t, "schedule", { scheduledAt: inSeconds(3600) });
  await waitFor("the first date's job to run", async () => (await c.jobs()).length === 1);
  await c.age(t);
  await sleep(600);
  await c.check(t, spans([150, "none"]), { campaign: "SCHEDULED" });
});

campaignTest("resumed while its date is still ahead: SCHEDULED again, and sent once then", async (ctx, c) => {
  const t = await c.seed(150);
  const at = inSeconds(4);
  await ctx.db.emailCampaign.update({ where: { id: t.id }, data: { status: "PAUSED", scheduledAt: new Date(at) } });
  await c.start();
  const resumed = await c.act(t, "resume");
  assert.equal(resumed.status, "SCHEDULED");
  assert.equal(ctx.vendor.calls.length, 0);
  await c.hasStatus(t, "SENT");
  assert.ok(Date.now() >= Date.parse(at), "sent early");
  await c.idle();
  await c.check(t, spans([150, "sent"]));
});

campaignTest("a scheduled campaign killed halfway goes on after the restart", async (ctx, c) => {
  const t = await c.seed();
  const io = await c.start({ REPEAT_HOLD: "before-vendor:2" });
  await c.act(t, "schedule", { scheduledAt: inSeconds(1) });
  await io.reached();
  await killAndRestart(ctx, c, t, io);
  await c.check(t, secondChunk("missed"));
});

// ---- What exists at the deploy ------------------------------------------

campaignTest("jobs from before the claims do nothing; the timer pauses the campaign", async (ctx, c) => {
  const t = await c.seed(150);
  await ctx.db.emailCampaign.update({ where: { id: t.id }, data: { status: "SENDING" } });
  const old = { campaignId: t.id, organizationId: t.orgId };
  const add = (name, data, jobId) => ctx.queue(CAMPAIGNS).add(name, data, { jobId, removeOnComplete: true });
  await add("dispatch", old, `dispatch:${t.id}:1`);
  await add("dispatch", old, `dispatch:${t.id}:resume`);
  await add("batch", { ...old, memberIds: ["x"], batchIndex: 0 }, `batch-${t.id}-0`);
  await c.start();
  await c.idle();
  await c.check(t, spans([150, "none"]), { campaign: "SENDING" });
  await c.pausedByTimer(t);
  await c.check(t, spans([150, "none"]), { campaign: "PAUSED" });
});

campaignTest("one address on two lists and in other letter case gets one email and one row", async (ctx, c) => {
  const t = await c.seed(150);
  const second = await ctx.db.emailRecipientList.create({ data: { organizationId: t.orgId, name: "again" } });
  await ctx.db.emailCampaignList.create({ data: { campaignId: t.id, listId: second.id } });
  // The first 50 again, in capitals, on the second list; 25 of them on the first one too.
  await ctx.db.emailRecipientListMember.createMany({
    data: t.emails.slice(0, 50).map((e) => ({ listId: second.id, email: e.toUpperCase(), source: "CSV_IMPORT" })),
  });
  await ctx.db.emailRecipientListMember.createMany({
    data: t.emails.slice(0, 25).map((e) => ({ listId: t.listId, email: e[0].toUpperCase() + e.slice(1), source: "CSV_IMPORT" })),
  });
  // Ten more are stored with capitals only, as rows from before addresses were lowercased.
  for (const email of t.emails.slice(100, 110)) {
    await ctx.db.emailRecipientListMember.updateMany({ where: { listId: t.listId, email }, data: { email: email.toUpperCase() } });
  }
  await c.start();
  await c.act(t, "send");
  await c.hasStatus(t, "SENT");
  await c.idle();
  await c.check(t, spans([150, "sent"]));
  assert.equal(ctx.vendor.requests.length, 150);
});

campaignTest("a reply-to at our reply domain is left out; the customer's own is kept", async (ctx, c) => {
  const env = { COLD_EMAIL_REPLY_DOMAIN: "reply.callora.test" };
  await c.start(env);
  for (const [replyTo, sent] of [["r-someone@reply.callora.test", undefined], ["sales@example.test", "sales@example.test"]]) {
    const t = await c.seed(1);
    await ctx.db.emailCampaign.update({ where: { id: t.id }, data: { replyTo } });
    await c.act(t, "send");
    await c.hasStatus(t, "SENT");
    assert.equal(ctx.vendor.requests.at(-1).replyTo, sent);
  }
});

// ---- Between the look and the claim (criterion 6) -----------------------

/**
 * Sends the first chunk, stops the job after its look at the second, makes
 * `change`, and lets it go on.
 */
async function changeBeforeSecondClaim(ctx, c, t, change) {
  const held = c.holdAnswer(1);
  await c.start();
  await c.act(t, "send");
  await held();
  const unlock = await c.holdBeforeClaim();
  ctx.vendor.release();
  await ctx.someoneWaits();
  await change();
  await unlock();
  await c.idle();
}

const twoLeftOut = spans([100, "sent"], [2, "none"], [48, "sent"]);
const setMember = (ctx, t, i, how) => {
  const where = { listId: t.listId, email: { in: t.emails.slice(i, i + 2) } };
  return how === "delete"
    ? ctx.db.emailRecipientListMember.deleteMany({ where })
    : ctx.db.emailRecipientListMember.updateMany({ where, data: { unsubscribedAt: new Date() } });
};

for (const [what, change] of Object.entries({
  "two people opt out": async (ctx, t) => {
    await ctx.optOut(t.emails[100], t.orgId);
    await ctx.optOut(t.emails[101], null);
  },
  "two people unsubscribe from the list": (ctx, t) => setMember(ctx, t, 100),
  "two people are removed from the list": (ctx, t) => setMember(ctx, t, 100, "delete"),
})) {
  campaignTest(`${what} between the look and the claim`, async (ctx, c) => {
    const t = await c.seed(150);
    await changeBeforeSecondClaim(ctx, c, t, () => change(ctx, t));
    await c.check(t, twoLeftOut);
  });
}

campaignTest("the list is deleted between the look and the claim: nobody more", async (ctx, c) => {
  const t = await c.seed(150);
  await changeBeforeSecondClaim(ctx, c, t, () =>
    ctx.db.emailRecipientList.update({ where: { id: t.listId }, data: { deletedAt: new Date() } }));
  await c.check(t, spans([100, "sent"], [50, "none"]));
});

const firstOnly = spans([100, "sent"], [50, "none"]);

/** Refused at the second claim: PAUSED; once it is put right, a resume mails only the rest. */
for (const [what, change, undo] of [
  ["the campaign is paused", (ctx, c, t) => c.act(t, "pause"), () => {}],
  [
    "the allowance is used up",
    (ctx, c, t) => ctx.db.plan.update({ where: { id: t.planId }, data: { maxEmailsPerMonth: 120 } }),
    (ctx, t) => ctx.db.plan.update({ where: { id: t.planId }, data: { maxEmailsPerMonth: 150 } }),
  ],
  [
    "the organisation is suspended",
    (ctx, c, t) => ctx.db.organization.update({ where: { id: t.orgId }, data: { status: "SUSPENDED" } }),
    (ctx, t) => ctx.db.organization.update({ where: { id: t.orgId }, data: { status: "ACTIVE" } }),
  ],
  [
    "the organisation is closed",
    (ctx, c, t) => ctx.db.organization.update({ where: { id: t.orgId }, data: { gdprDeletedAt: new Date() } }),
  ],
]) {
  campaignTest(`${what} between the look and the claim: PAUSED, nothing kept`, async (ctx, c) => {
    const t = await c.seed(150);
    await changeBeforeSecondClaim(ctx, c, t, () => change(ctx, c, t));
    await c.check(t, firstOnly, { campaign: "PAUSED" });
    assert.equal(ctx.vendor.calls.length, 1);
    if (!undo) return;
    await undo(ctx, t);
    await c.act(t, "resume");
    await c.hasStatus(t, "SENT");
    await c.idle();
    await c.check(t, spans([150, "sent"]));
  });
}

campaignTest("paused and deleted between the look and the claim: nothing more is sent", async (ctx, c) => {
  const t = await c.seed(150);
  await changeBeforeSecondClaim(ctx, c, t, async () => {
    await c.act(t, "pause");
    const res = await ctx.api(t, `/api/email-marketing/campaigns/${t.id}`, { method: "DELETE" });
    assert.equal(res.status, 204);
  });
  await c.check(t, firstOnly, { campaign: "PAUSED" });
});

campaignTest("the sender's domain is suspended while a chunk is out: the next is not sent", async (ctx, c) => {
  const t = await c.seed(150);
  const held = c.holdAnswer(1);
  await c.start();
  await c.act(t, "send");
  await held();
  await ctx.db.coldEmailDomain.update({ where: { id: t.domainId }, data: { status: "SUSPENDED" } });
  ctx.vendor.release();
  await c.idle();
  await c.check(t, firstOnly, { campaign: "PAUSED" });
});

// ---- The timer ----------------------------------------------------------

campaignTest("the timer pauses a campaign without a job, and leaves those whose job is alive", async (ctx, c) => {
  const active = await c.seed(1);
  const later = await c.seed(1);
  const lost = await c.seed(1);
  const lostLater = await c.seed(1);
  const far = new Date(Date.now() + 3_600_000);
  await ctx.db.emailCampaign.update({ where: { id: lost.id }, data: { status: "SENDING" } });
  await ctx.db.emailCampaign.update({ where: { id: lostLater.id }, data: { status: "SCHEDULED", scheduledAt: far } });
  ctx.vendor.holdIf = () => true;
  const io = await c.start();
  await c.act(active, "send");
  await waitFor("the held request", () => ctx.vendor.held.length === 1);
  await c.act(later, "schedule", { scheduledAt: far.toISOString() });
  for (const t of [active, later, lost, lostLater]) await c.age(t);
  await c.hasStatus(lost, "PAUSED");
  await c.hasStatus(lostLater, "PAUSED");
  await io.sweptAgain(4);
  assert.deepEqual([await c.status(active), await c.status(later)], ["SENDING", "SCHEDULED"]);
  assert.equal(ctx.vendor.calls.length, 1, "the timer started one");
  assert.equal((await c.jobs()).length, 2, "the timer queued one");
  ctx.vendor.release();
  await c.hasStatus(active, "SENT");
});

// ---- SIGTERM (criterion 12) ---------------------------------------------

for (const [what, answerAfter, first, limit] of [
  ["answered two seconds later", 2_000, "sent", 12_000],
  ["never answered", null, "unknown", 25_000],
]) {
  campaignTest(`SIGTERM with a batch ${what}: the job is handed back, the rest is sent once`, async (ctx, c) => {
    const t = await c.seed();
    const held = c.holdAnswer(1);
    const io = await c.start();
    await c.act(t, "send");
    await held();
    const ending = io.terminate();
    if (answerAfter) {
      await sleep(answerAfter);
      ctx.vendor.release();
    }
    const end = await ending;
    assert.deepEqual([end.code, end.signal], [0, null], "exit");
    assert.ok(end.ms < limit, `took ${end.ms} ms to exit`);
    const [job, ...others] = await c.jobs(["delayed", "waiting"]);
    assert.ok(job && !others.length, "the job was not handed back");
    assert.equal(await ctx.queue(CAMPAIGNS).getActiveCount(), 0, "a job was left to stall");
    assert.equal(ctx.vendor.calls.length, 1, "a chunk was started while stopping");
    const stalls = () => ctx.redis.hget(`bull:${CAMPAIGNS}:${job.id}`, "stc");
    assert.equal(Number((await stalls()) ?? 0), 0);
    ctx.vendor.release();
    const unlock = await c.holdWrites("EmailCampaign", "UPDATE", `NEW.status = 'SENT'`);
    await c.start();
    await ctx.someoneWaits();
    assert.equal(Number((await stalls()) ?? 0), 0, "stall count");
    assert.equal(Number((await ctx.redis.hget(`bull:${CAMPAIGNS}:${job.id}`, "atm")) ?? 0), 0, "an attempt was spent");
    await unlock();
    await c.hasStatus(t, "SENT");
    await c.idle();
    await c.check(t, spans([100, first], [150, "sent"]));
  });
}

// ---- Other organisations (criterion 13) ---------------------------------

campaignTest("another organisation's id in a job, a list or a request changes and shows nothing", async (ctx, c) => {
  const a = await c.seed(150);
  const b = await c.seed(1);
  await ctx.db.emailCampaign.update({ where: { id: a.id }, data: { status: "SENDING" } });
  await c.start();
  const state = async () => [await c.row(a), await c.sends(a), await ctx.attempts(a), await ctx.used(a)];
  const before = await state();
  // B's organisation in a job for A's campaign.
  await c.queue(a, { organizationId: b.orgId });
  await c.idle();
  const asB = { ...b, id: a.id };
  for (const action of ["send", "pause", "resume"]) assert.equal((await c.call(asB, action)).status, 404, action);
  assert.equal((await c.call(asB, "schedule", { scheduledAt: inSeconds(3600) })).status, 404);
  for (const path of ["", "/analytics", "/recipients"]) {
    assert.equal((await ctx.api(b, `/api/email-marketing/campaigns/${a.id}${path}`)).status, 404, path);
  }
  assert.deepEqual(await state(), before);
  assert.equal(ctx.vendor.calls.length, 0);

  // A's list linked to B's campaign, and B's opt-out of one of A's people.
  await ctx.db.emailCampaignList.create({ data: { campaignId: b.id, listId: a.listId } });
  await ctx.optOut(a.emails[0], b.orgId);
  await c.act(b, "send");
  await c.hasStatus(b, "SENT");
  await c.idle();
  await c.check(b, ["sent"]);
  assert.deepEqual(await state(), before);
  await c.queue(a);
  await c.hasStatus(a, "SENT");
  await c.check(a, spans([150, "sent"]));
});

// =====================================================================
// Automations (CAL-157; criteria 1-3, 5-9, 11-13), over SMTP.
// =====================================================================

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

/**
 * A mail server that keeps what it is given. `messages` has one entry for each
 * message received in full; `status(message)` answers it (250, 4xx, 5xx or
 * "cut"), `rcpt(to)` answers the address before that, `login(n)` the Nth login,
 * and `holdIf(message, n)` keeps the answer back. Its refusals quote the address,
 * as real servers do, so that the log check would see it repeated.
 */
async function fakeMail(port) {
  const mail = { messages: [], held: [], logins: 0, holdIf: () => false, status: () => 250, rcpt: () => 250, login: () => true };
  const sockets = new Set();
  const answer = (m) => {
    m.code = mail.status(m);
    if (m.code === "cut") return m.socket.destroy();
    m.socket.write(`${m.code} <${m.to}> ${m.code === 250 ? "queued" : "refused"}\r\n`);
  };
  const serve = (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    socket.setEncoding("utf8");
    const say = (line) => socket.write(`${line}\r\n`);
    let buffer = "";
    let to = "";
    let data = null;
    const command = (line) => {
      const verb = line.slice(0, 4).toUpperCase();
      if (verb === "EHLO") return say("250-fake\r\n250 AUTH PLAIN");
      if (verb === "AUTH") return say(mail.login(++mail.logins) ? "235 ok" : "535 wrong login");
      if (verb === "MAIL") return say("250 ok");
      if (verb === "RCPT") {
        to = /<(.*)>/.exec(line)?.[1] ?? "";
        const code = mail.rcpt(to);
        if (code === "cut") return socket.destroy();
        return say(`${code} <${to}> ${code === 250 ? "ok" : "refused"}`);
      }
      if (verb === "DATA") {
        data = [];
        return say("354 go on");
      }
      if (verb === "QUIT") return socket.end("221 bye\r\n");
      return say("250 ok");
    };
    socket.on("data", (chunk) => {
      buffer += chunk;
      for (let end = buffer.indexOf("\r\n"); end >= 0; end = buffer.indexOf("\r\n")) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        if (!data) command(line);
        else if (line !== ".") data.push(line);
        else {
          const subject = data.find((l) => l.startsWith("Subject: "))?.slice(9);
          const message = { to, subject, body: data.join("\n"), socket };
          data = null;
          mail.messages.push(message);
          if (mail.holdIf(message, mail.messages.length)) mail.held.push(message);
          else answer(message);
        }
      }
    });
    say("220 fake ESMTP");
  };
  mail.up = () =>
    new Promise((resolve, reject) => {
      mail.server = net.createServer(serve);
      mail.server.once("error", reject);
      mail.server.listen(port, "127.0.0.1", resolve);
    });
  /** Connections are refused from here until `up`. */
  mail.down = () =>
    new Promise((resolve) => {
      mail.server.close(() => resolve());
      sockets.forEach((s) => s.destroy());
    });
  mail.release = () => {
    mail.holdIf = () => false;
    mail.held.splice(0).forEach(answer);
  };
  await mail.up();
  return mail;
}

const send = (template) => ({ kind: "SEND_EMAIL", templateId: template });
const wait = (days) => ({ kind: "WAIT", days });
const branch = (ifTrue, ifFalse) => ({ kind: "BRANCH", condition: { field: "plan", op: "=", value: "pro" }, ifTrue, ifFalse });
/** Two emails, one after the other. */
const TWO_EMAILS = (one, two) => [send(one), send(two)];

const AUTOMATION = {
  name: "automation",
  /** Two templates, one automation and a run for each person, due now and in this order. */
  async seed(ctx, orgId, emails, { sequence = TWO_EMAILS, context = {} } = {}) {
    const templates = [];
    for (const subject of [STEP_ONE, STEP_TWO]) {
      templates.push(
        await ctx.db.emailTemplate.create({ data: { organizationId: orgId, name: subject, subject, htmlBody: BODY } }),
      );
    }
    const automation = await ctx.db.emailAutomation.create({
      data: {
        organizationId: orgId,
        name: "follow up",
        trigger: "DEAL_WON",
        active: true,
        sequence: sequence(...templates.map((t) => t.id)),
      },
    });
    const recipients = [];
    for (const [i, email] of emails.entries()) {
      recipients.push(
        await ctx.db.emailAutomationRun.create({
          data: {
            organizationId: orgId,
            automationId: automation.id,
            status: "RUNNING",
            triggeredAt: past((emails.length - i) * 60_000),
            // The timer takes them by due time, so this is their order.
            context: { email, ...context, _next: { at: Date.now() - (emails.length - i) * 1_000, tries: 0 } },
          },
        }),
      );
    }
    return { sequence: { ...automation, templates }, recipients };
  },
};

/** Adds the automations' helpers, and their mail server, to a case. */
async function automations(ctx) {
  const { db } = ctx;
  const mail = await fakeMail(ctx.ports.mail);
  ctx.onClose(() => mail.down());

  const seed = async (n = 1, options = {}) => {
    const id = randomUUID().slice(0, 8);
    const emails = Array.from({ length: n }, (_v, i) => `run${i + 1}-${id}@prospect.test`);
    emails.forEach(ctx.private);
    const kind = { ...AUTOMATION, seed: (c, orgId, to) => AUTOMATION.seed(c, orgId, to, options) };
    return ctx.seed(kind, { emails, limit: options.limit ?? null });
  };
  const env = (extra = {}) => ({
    REPEAT_AUTOMATIONS: "1",
    SMTP_HOST: "127.0.0.1",
    SMTP_PORT: String(ctx.ports.mail),
    ...extra,
  });
  const start = (extra, port) => ctx.start(env(extra), port);
  const queue = ctx.queue("email-automation");

  const run = (t, i = 0) => db.emailAutomationRun.findUnique({ where: { id: t.recipients[i].id } });
  const runs = async (t) => Promise.all(t.recipients.map((_r, i) => run(t, i)));
  const next = async (t, i = 0) => (await run(t, i)).context._next;
  const attempts = async (t, i = 0) =>
    (await ctx.attempts(t)).filter((a) => a.stepKey.startsWith(`automation:${t.recipients[i].id}:`));
  const logs = async (t, i = 0) =>
    (await db.emailLog.findMany({ where: { organizationId: t.orgId, recipient: t.emails[i] }, orderBy: { createdAt: "asc" } }))
      .map((l) => l.status);
  /** Messages for one person that may have reached them. */
  const got = (t, i = 0, subject = STEP_ONE) =>
    mail.messages.filter((m) => m.to === t.emails[i] && m.subject === subject && !(m.code >= 400)).length;
  const nobodyTwice = () => {
    const counts = {};
    for (const m of mail.messages) if (!(m.code >= 400)) counts[`${m.to} | ${m.subject}`] = (counts[`${m.to} | ${m.subject}`] ?? 0) + 1;
    assert.deepEqual(Object.entries(counts).filter(([, n]) => n > 1), [], "emailed twice");
  };

  /** No run is due and no job waits or runs, also none left behind by a killed process. */
  const quiet = () =>
    waitFor("the automations to be quiet", async () => {
      const [{ n }] = await db.$queryRaw`SELECT count(*)::int AS n FROM "EmailAutomationRun"
        WHERE "status" = 'RUNNING' AND ("context"#>>'{_next,at}')::numeric <= ${Date.now()}`;
      if (n) return false;
      const counts = await queue.getJobCounts("active", "waiting", "prioritized", "delayed");
      return Object.values(counts).every((c) => !c);
    });
  /** As if `ms` had passed: what is stored comes that much closer. */
  const pass = async (ms) => {
    await db.$executeRaw`UPDATE "ContactAttempt" SET "claimedAt" = "claimedAt" - ${ms / 1000} * interval '1 second'
      WHERE "state" = 'CLAIMED'`;
    await db.$executeRaw`UPDATE "EmailAutomationRun"
      SET "context" = jsonb_set("context"::jsonb, '{_next,at}', to_jsonb(("context"#>>'{_next,at}')::bigint - ${BigInt(ms)}))
      WHERE "status" = 'RUNNING' AND "context"#>>'{_next,at}' IS NOT NULL`;
  };
  /** Hours go by until no run of the case is RUNNING any more. */
  const settle = async (t) => {
    for (let round = 0; round < 15; round++) {
      await quiet();
      if ((await runs(t)).every((r) => r.status !== "RUNNING")) return;
      await pass(61 * MINUTE);
    }
    assert.fail("a run is still RUNNING after 15 hours");
  };

  /**
   * Each run's end:
   *   sent     every email once, COMPLETED
   *   unknown  one message, result not known: UNKNOWN, nothing later
   *   missed   claimed, never sent: UNKNOWN, nothing later
   *   refused  refused for good: FAILED, unit back, nothing later
   * Then a month goes by and nothing more is sent.
   */
  const check = async (t, expected, { emails: steps = 2 } = {}) => {
    nobodyTwice();
    const subjects = [STEP_ONE, STEP_TWO].slice(0, steps);
    for (const [i, outcome] of expected.entries()) {
      const r = await run(t, i);
      const all = (one) => Array(steps).fill(one);
      const first = (one) => [one, ...Array(steps - 1).fill(0)];
      assert.deepEqual(
        {
          run: r.status,
          messages: subjects.map((s) => got(t, i, s)),
          claims: (await attempts(t, i)).map((a) => a.state),
          log: await logs(t, i),
        },
        {
          sent: { run: "COMPLETED", messages: all(1), claims: all("ACCEPTED"), log: all("SENT") },
          unknown: { run: "UNKNOWN", messages: first(1), claims: ["UNKNOWN"], log: ["UNKNOWN"] },
          missed: { run: "UNKNOWN", messages: first(0), claims: ["UNKNOWN"], log: ["UNKNOWN"] },
          refused: { run: "FAILED", messages: first(0), claims: ["RELEASED"], log: ["FAILED"] },
        }[outcome],
        `run ${i + 1} (${outcome})`,
      );
    }
    const all = await ctx.attempts(t);
    const counted = all.filter((a) => a.state === "ACCEPTED" || a.state === "UNKNOWN").length;
    assert.equal(await ctx.used(t), counted, "emailsSent and accepted plus unknown attempts");
    assert.equal(all.reduce((n, a) => n + a.units, 0), counted, "units on the attempts");
    assert.equal(all.filter((a) => a.state === "CLAIMED").length, 0, "claims left open");
    const before = mail.messages.length;
    await pass(30 * DAY);
    await quiet();
    assert.equal(mail.messages.length, before, "sent again a month later");
  };
  /** Nothing is claimed, charged or logged, and nothing reached anyone. */
  const untouched = async (t) => {
    assert.deepEqual(
      [(await ctx.attempts(t)).filter((a) => a.state !== "RELEASED").length, await ctx.used(t), (await logs(t)).length],
      [0, 0, 0],
      "claims, units, log rows",
    );
    assert.equal(mail.messages.filter((m) => !(m.code >= 400)).length, 0, "a message got through");
  };
  /** How often this process reported a job's error. */
  const reported = async () => {
    const text = await (await fetch(`http://127.0.0.1:${ctx.ports.io}/metrics`)).text();
    return text
      .split("\n")
      .filter((l) => l.startsWith("callora_errors_total{") && l.includes('service="notification-service"') && l.includes('kind="job"'))
      .reduce((n, l) => n + Number(l.split(" ").at(-1)), 0);
  };

  return {
    mail, seed, start, env, queue, run, runs, next, attempts, logs, got, quiet, pass, settle, check, untouched,
    nobodyTwice, reported,
  };
}

const automationTest = (name, body) =>
  test(`automation: ${name}`, async (ctx) => body(ctx, await automations(ctx)));

const RUNS3 = ["sent", "sent", "sent"];

// ---- SIGKILL at each point (criteria 1, 2, 3, 7, 9) ---------------------

automationTest("SIGKILL before the take", async (ctx, a) => {
  const t = await a.seed(3);
  const unlock = await ctx.lockRows("EmailAutomationRun", t.recipients[1].id);
  const io = await a.start();
  await ctx.someoneWaits();
  await io.kill();
  await ctx.endWaiting();
  await unlock();
  assert.equal((await a.next(t, 1)).tries, 0, "taken");
  await a.start();
  await a.settle(t);
  await a.check(t, RUNS3);
});

for (const [what, hold, outcome, flush] of [
  ["after the take", "after-take:2", "sent"],
  ["after the claim, before the send", "before-vendor:2", "missed"],
  ["after the claim, then Redis is emptied", "before-vendor:2", "missed", true],
  ["after the answer, before it is saved", "after-answer:2", "unknown"],
]) {
  automationTest(`SIGKILL ${what}`, async (ctx, a) => {
    const t = await a.seed(3);
    const io = await a.start({ REPEAT_HOLD: hold });
    await io.reached();
    await io.kill();
    if (flush) await ctx.redis.flushdb();
    const { at, tries } = await a.next(t, 1);
    assert.equal(tries, 1);
    assert.ok(at - Date.now() > MINUTE && at - Date.now() <= 2 * MINUTE, `due again in ${at - Date.now()} ms`);
    await a.start();
    // The others go on; the killed one is left alone until its time.
    await a.quiet();
    assert.deepEqual([(await a.run(t, 0)).status, (await a.run(t, 2)).status], ["COMPLETED", "COMPLETED"]);
    assert.equal((await a.run(t, 1)).status, "RUNNING");
    assert.equal(a.got(t, 1), outcome === "unknown" ? 1 : 0, "sent before its time");
    await a.settle(t);
    await a.check(t, ["sent", outcome, "sent"]);
  });
}

automationTest("SIGKILL while the claim's transaction is open", async (ctx, a) => {
  const t = await a.seed(3);
  const unlock = await ctx.lockRows("UsageRecord", t.usageId);
  const io = await a.start();
  await ctx.someoneWaits();
  await io.kill();
  await ctx.endWaiting();
  await unlock();
  assert.deepEqual([(await ctx.attempts(t)).length, a.mail.messages.length], [0, 0], "half a claim, or a message");
  await a.start();
  await a.settle(t);
  await a.check(t, RUNS3);
});

automationTest("SIGKILL while the mail server holds the message", async (ctx, a) => {
  const t = await a.seed(3);
  a.mail.holdIf = (_m, n) => n === 2;
  const io = await a.start();
  await waitFor("the held message", () => a.mail.held.length === 1);
  await io.kill();
  a.mail.release();
  await a.start();
  await a.settle(t);
  await a.check(t, ["sent", "unknown", "sent"]);
});

automationTest("SIGKILL after the result is saved, before the job is done", async (ctx, a) => {
  const t = await a.seed(3);
  const io = await a.start({ REPEAT_HOLD: "after-save:2" });
  await io.reached();
  assert.deepEqual([(await a.run(t, 1)).currentStep, (await a.attempts(t, 1)).map((x) => x.state)], [1, ["ACCEPTED"]]);
  await io.kill();
  await a.start();
  await a.settle(t);
  await a.check(t, RUNS3);
});

automationTest("killed twice, at the send and again after the answer", async (ctx, a) => {
  const t = await a.seed(3);
  const first = await a.start({ REPEAT_HOLD: "before-vendor:1" });
  await first.reached();
  await first.kill();
  const second = await a.start({ REPEAT_HOLD: "after-answer:1" });
  await second.reached();
  await second.kill();
  await a.start();
  await a.settle(t);
  await a.check(t, ["missed", "unknown", "sent"]);
});

automationTest("killed twice in the same job, before the claim: still picked up, sent once", async (ctx, a) => {
  const t = await a.seed(1);
  for (let kill = 1; kill <= 2; kill++) {
    const io = await a.start({ REPEAT_HOLD: "after-take:1" });
    await io.reached();
    assert.equal((await a.next(t)).tries, kill);
    await io.kill();
    await a.pass(61 * MINUTE);
  }
  await a.start();
  await a.settle(t);
  await a.check(t, ["sent"]);
});

// ---- Waits and Redis (criterion 7) --------------------------------------

const WAITS = { sequence: (one, two) => [send(one), wait(3), send(two)] };

/** The second email goes out when three days are over, and not five minutes before. */
async function waitsOut(a, t, at) {
  await a.quiet();
  assert.equal((await a.next(t)).at, at, "the wait was changed");
  await a.pass(at - Date.now() - 5 * MINUTE);
  await a.quiet();
  assert.equal(a.got(t, 0, STEP_TWO), 0, "sent before the wait was over");
  await a.pass(10 * MINUTE);
  await a.quiet();
  assert.deepEqual([a.got(t), a.got(t, 0, STEP_TWO)], [1, 1]);
  await a.check(t, ["sent"]);
}

automationTest("Redis emptied during a wait: it goes on, and the wait isn't shortened", async (ctx, a) => {
  const t = await a.seed(1, WAITS);
  const io = await a.start();
  await waitFor("the wait", async () => (await a.run(t)).currentStep === 2);
  const { at } = await a.next(t);
  assert.ok(at - Date.now() > 3 * DAY - MINUTE, "shorter than three days");
  await io.kill();
  await ctx.redis.flushdb();
  await a.start();
  await waitsOut(a, t, at);
});

automationTest("SIGKILL before a wait is saved: it waits its full time from the next try", async (ctx, a) => {
  const t = await a.seed(1, WAITS);
  await ctx.db.$executeRawUnsafe(`CREATE FUNCTION hold_wait() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW."currentStep" = 2 AND OLD."currentStep" = 1 THEN PERFORM pg_advisory_xact_lock(157); END IF;
      RETURN NEW;
    END $$`);
  await ctx.db.$executeRawUnsafe(
    `CREATE TRIGGER hold_wait BEFORE UPDATE ON "EmailAutomationRun" FOR EACH ROW EXECUTE FUNCTION hold_wait()`,
  );
  const unlock = await ctx.lockWith((tx) => tx.$queryRawUnsafe("SELECT pg_advisory_xact_lock(157)::text"));
  const io = await a.start();
  await ctx.someoneWaits();
  await io.kill();
  await ctx.endWaiting();
  await unlock();
  assert.equal((await a.run(t)).currentStep, 1);
  await a.pass(3 * MINUTE);
  const from = Date.now();
  await a.start();
  await waitFor("the wait", async () => (await a.run(t)).currentStep === 2);
  const { at } = await a.next(t);
  assert.ok(at >= from + 3 * DAY, "shorter than three days");
  await waitsOut(a, t, at);
});

automationTest("Redis emptied between two steps: the next is sent once", async (ctx, a) => {
  const t = await a.seed(2);
  const io = await a.start({ REPEAT_HOLD: "after-save:1" });
  await io.reached();
  await io.kill();
  await ctx.redis.flushdb();
  await a.start();
  await a.settle(t);
  await a.check(t, ["sent", "sent"]);
});

// ---- Copies and old jobs (criterion 4) ----------------------------------

automationTest("two processes take one run at once: one of them works on it, one email a step", async (ctx, a) => {
  const t = await a.seed(1);
  const unlock = await ctx.lockRows("EmailAutomationRun", t.recipients[0].id);
  const hold = { REPEAT_HOLD: "after-take:1" };
  const procs = [await a.start(hold), await a.start(hold, ctx.ports.io2)];
  await ctx.someoneWaits(1);
  // The first worker is busy, so the second process takes this one.
  await a.queue.add("tick", { runId: t.recipients[0].id }, { removeOnComplete: true });
  await ctx.someoneWaits(2);
  await unlock();
  // One goes on to the mail server; the other's job ends without doing anything.
  await waitFor("one of the two jobs to end", async () => procs.some((p) => p.held) && (await a.queue.getActiveCount()) === 1);
  assert.equal(procs.filter((p) => p.held).length, 1, "both took the run");
  assert.equal((await a.next(t)).tries, 1);
  procs.forEach((p) => p.release());
  await a.settle(t);
  await a.check(t, ["sent"]);
});

automationTest("old and repeated tick jobs add nothing; a run without a time is never touched", async (ctx, a) => {
  const t = await a.seed(3, { sequence: (one, two) => [send(one), wait(3), send(two)] });
  const [plain, waiting, old] = t.recipients.map((r) => r.id);
  await ctx.db.emailAutomationRun.update({ where: { id: old }, data: { context: { email: t.emails[2] } } });
  await ctx.db.emailAutomationRun.update({
    where: { id: waiting },
    data: { currentStep: 2, context: { email: t.emails[1], _next: { at: Date.now() + 3 * DAY, tries: 0 } } },
  });
  const before = [await a.run(t, 1), await a.run(t, 2)];
  const io = await a.start({ REPEAT_AUTOMATION_CONCURRENCY: "8" });
  const add = () =>
    Promise.all(
      [plain, waiting, old].flatMap((runId) =>
        [undefined, 0, 1, 2].map((sentStep) => a.queue.add("tick", { runId, sentStep }, { removeOnComplete: true })),
      ),
    );
  await add();
  await waitFor("the wait", async () => (await a.run(t)).currentStep === 2);
  await add();
  await io.sweptAgain();
  await a.quiet();
  assert.deepEqual([await a.run(t, 1), await a.run(t, 2)], before);
  assert.deepEqual(a.mail.messages.map((m) => m.to), [t.emails[0]]);
  assert.equal(await ctx.used(t), 1);
});

// ---- What the mail server answers (criteria 3, 5, 9) --------------------

for (const [what, { env, arrange, messages = 1 }] of Object.entries({
  "a cut connection after the message": { arrange: (a) => (a.mail.status = () => "cut") },
  "a cut connection before the message": { arrange: (a) => (a.mail.rcpt = () => "cut"), messages: 0 },
  "no answer within the time limit": {
    env: { REPEAT_SMTP_TIMEOUT_MS: "800" },
    arrange: (a) => (a.mail.holdIf = () => true),
  },
})) {
  automationTest(`${what}: unknown, nothing later`, async (ctx, a) => {
    const t = await a.seed(1);
    arrange(a);
    await a.start(env);
    await a.settle(t);
    assert.equal(a.mail.messages.length, messages);
    // Before the message nothing can have arrived, but it isn't known either way.
    await a.check(t, [messages ? "unknown" : "missed"]);
  });
}

for (const [what, at, code] of [
  ["a 550 for the address", "rcpt", 550],
  ["a 554 for the message", "status", 554],
]) {
  automationTest(`${what}: FAILED, unit back, no later email`, async (ctx, a) => {
    const t = await a.seed(1);
    a.mail[at] = () => code;
    await a.start();
    await a.settle(t);
    a.mail[at] = () => 250;
    await a.check(t, ["refused"]);
    assert.equal(a.mail.messages.filter((m) => m.code === code).length, at === "status" ? 1 : 0);
  });
}

/**
 * One try that certainly sent nothing: the run stays, no claim or unit is left,
 * it is due again in 2 minutes; once put right, sent once.
 */
async function triedLater(ctx, a, t) {
  await waitFor("the try", async () => (await a.next(t)).tries === 1);
  await a.quiet();
  const { at, tries } = await a.next(t);
  const run = await a.run(t);
  assert.deepEqual([run.status, run.currentStep, tries], ["RUNNING", 0, 1]);
  assert.ok(at - Date.now() > MINUTE && at - Date.now() <= 2 * MINUTE, `due again in ${at - Date.now()} ms`);
  assert.ok((await a.attempts(t)).every((x) => x.state === "RELEASED" && x.units === 0), "a claim is held");
  await a.untouched(t);
}

for (const [what, at, code] of [
  ["a 451 for the address", "rcpt", 451],
  ["a 452 for the message", "status", 452],
]) {
  automationTest(`${what}: nothing kept, then sent once`, async (ctx, a) => {
    const t = await a.seed(1);
    a.mail[at] = () => code;
    await a.start();
    await triedLater(ctx, a, t);
    a.mail[at] = () => 250;
    await a.settle(t);
    await a.check(t, ["sent"]);
  });
}

automationTest("a mail server that is down: nothing claimed, then sent once", async (ctx, a) => {
  const t = await a.seed(1);
  await a.mail.down();
  await a.start();
  await triedLater(ctx, a, t);
  assert.deepEqual(await ctx.attempts(t), [], "claimed while the server was down");
  await a.mail.up();
  await a.settle(t);
  await a.check(t, ["sent"]);
});

automationTest("a connection refused after the claim: released, then sent once", async (ctx, a) => {
  const t = await a.seed(1);
  const io = await a.start({ REPEAT_HOLD: "before-vendor:1" });
  await io.reached();
  await a.mail.down();
  io.release();
  await triedLater(ctx, a, t);
  assert.deepEqual((await a.attempts(t)).map((x) => x.state), ["RELEASED"]);
  await a.mail.up();
  await a.settle(t);
  await a.check(t, ["sent"]);
});

automationTest("a wrong login: nothing claimed, then sent once", async (ctx, a) => {
  const t = await a.seed(1);
  a.mail.login = () => false;
  await a.start({ SMTP_USER: "u", SMTP_PASS: "wrong" });
  await triedLater(ctx, a, t);
  assert.deepEqual(await ctx.attempts(t), []);
  a.mail.login = () => true;
  await a.settle(t);
  await a.check(t, ["sent"]);
});

automationTest("the login is refused at the send, after the claim: released, then sent once", async (ctx, a) => {
  const t = await a.seed(1);
  // The first login is the check before the claim, the second the send.
  a.mail.login = (n) => n !== 2;
  await a.start({ SMTP_USER: "u", SMTP_PASS: "p" });
  await triedLater(ctx, a, t);
  assert.deepEqual((await a.attempts(t)).map((x) => x.state), ["RELEASED"]);
  await a.settle(t);
  await a.check(t, ["sent"]);
});

// ---- Between the job and the send (criterion 6) -------------------------

for (const [what, change, status, log] of [
  ["the allowance is used up", (ctx, a, t) => ctx.db.plan.update({ where: { id: t.planId }, data: { maxEmailsPerMonth: 0 } }), "COMPLETED", ["QUOTA_EXCEEDED", "QUOTA_EXCEEDED"]],
  ["the address opts out", (ctx, a, t) => ctx.optOut(t.emails[0], t.orgId), "COMPLETED", ["SUPPRESSED", "SUPPRESSED"]],
  ["the address opts out of everything", (ctx, a, t) => ctx.optOut(t.emails[0], null), "COMPLETED", ["SUPPRESSED", "SUPPRESSED"]],
  ["the organisation is suspended", (ctx, a, t) => ctx.db.organization.update({ where: { id: t.orgId }, data: { status: "SUSPENDED" } }), "PAUSED", []],
  ["the organisation is closed", (ctx, a, t) => ctx.db.organization.update({ where: { id: t.orgId }, data: { gdprDeletedAt: new Date() } }), "PAUSED", []],
  ["the run is paused", (ctx, a, t) => ctx.db.emailAutomationRun.update({ where: { id: t.recipients[0].id }, data: { status: "PAUSED" } }), "PAUSED", []],
]) {
  automationTest(`${what} between the job and the send`, async (ctx, a) => {
    const t = await a.seed(1);
    const io = await a.start({ REPEAT_HOLD: "after-take:1" });
    await io.reached();
    await change(ctx, a, t);
    io.release();
    await a.settle(t);
    assert.deepEqual([(await a.run(t)).status, await a.logs(t)], [status, log]);
    assert.deepEqual([(await ctx.attempts(t)).length, await ctx.used(t), a.mail.messages.length], [0, 0, 0]);
  });
}

automationTest("switched off while a run was taken, then restarted: paused, nothing sent", async (ctx, a) => {
  const t = await a.seed(3);
  const io = await a.start({ REPEAT_HOLD: "after-take:1" });
  await io.reached();
  await io.kill();
  const off = await ctx.start(a.env({ REPEAT_AUTOMATIONS: "0" }));
  await waitFor("the runs to be paused", async () => (await a.runs(t)).every((r) => r.status === "PAUSED"));
  await waitFor("the automation to be off", async () =>
    !(await ctx.db.emailAutomation.findUnique({ where: { id: t.sequence.id } })).active);
  await off.sweptAgain();
  assert.equal((await ctx.db.emailAutomation.findUnique({ where: { id: t.sequence.id } })).active, false);
  await off.kill();
  // Switched on again: paused runs stay.
  const on = await a.start();
  await a.pass(DAY);
  await on.sweptAgain();
  await a.quiet();
  assert.deepEqual((await a.runs(t)).map((r) => r.status), ["PAUSED", "PAUSED", "PAUSED"]);
  await a.untouched(t);
});

automationTest("an opt-out saved while the process was down", async (ctx, a) => {
  const t = await a.seed(1);
  const io = await a.start({ REPEAT_HOLD: "after-take:1" });
  await io.reached();
  await io.kill();
  await ctx.optOut(t.emails[0], t.orgId);
  await a.start();
  await a.settle(t);
  assert.deepEqual(await a.logs(t), ["SUPPRESSED", "SUPPRESSED"]);
  assert.deepEqual([(await ctx.attempts(t)).length, await ctx.used(t), a.mail.messages.length], [0, 0, 0]);
});

// ---- Tries (criterion 8) ------------------------------------------------

automationTest("a check that always fails: backs off, FAILED after 12 tries, one report", async (ctx, a) => {
  const t = await a.seed(1);
  await a.mail.down();
  const io = await a.start();
  const waits = [];
  for (let tries = 1; tries <= 11; tries++) {
    await waitFor(`try ${tries}`, async () => (await a.next(t)).tries === tries);
    await a.quiet();
    waits.push(Math.round(((await a.next(t)).at - Date.now()) / MINUTE));
    assert.equal((await a.run(t)).status, "RUNNING");
    await a.pass(61 * MINUTE);
  }
  await waitFor("the run to fail", async () => (await a.run(t)).status === "FAILED");
  assert.deepEqual(waits, [2, 4, 8, 16, 32, 60, 60, 60, 60, 60, 60]);
  assert.equal((await a.next(t)).tries, 12);
  await a.mail.up();
  await a.pass(30 * DAY);
  await io.sweptAgain();
  await a.quiet();
  assert.equal(await a.reported(), 1, "reports");
  assert.equal(io.log.split("[email-automation] run failed").length - 1, 1, "failures logged");
  assert.deepEqual(await ctx.attempts(t), []);
  await a.untouched(t);
});

automationTest("an unreadable suppression list: nothing sent until it can be read, then once", async (ctx, a) => {
  const t = await a.seed(1);
  await ctx.db.$executeRawUnsafe(`ALTER TABLE "EmailSuppression" RENAME TO "EmailSuppressionAway"`);
  await a.start();
  for (let tries = 1; tries <= 3; tries++) {
    await waitFor(`try ${tries}`, async () => (await a.next(t)).tries === tries);
    await a.quiet();
    assert.deepEqual([(await ctx.attempts(t)).length, await ctx.used(t), a.mail.messages.length], [0, 0, 0]);
    if (tries < 3) await a.pass(61 * MINUTE);
  }
  await ctx.db.$executeRawUnsafe(`ALTER TABLE "EmailSuppressionAway" RENAME TO "EmailSuppression"`);
  await a.settle(t);
  await a.check(t, ["sent"]);
  assert.equal(await a.reported(), 0);
});

// ---- Branches -----------------------------------------------------------

for (const [what, sequence, sent] of [
  ["back to an earlier email", (one) => [send(one), branch(0, 0)], 1],
  ["to itself", (one) => [branch(0, 1), send(one)], 0],
  ["back on one side only", (one) => [branch(1, 0), send(one)], 0],
]) {
  automationTest(`a stored branch ${what}: FAILED, no email from it`, async (ctx, a) => {
    const t = await a.seed(1, { sequence, context: { plan: "free" } });
    const io = await a.start();
    await a.settle(t);
    await a.pass(30 * DAY);
    await a.quiet();
    assert.equal((await a.run(t)).status, "FAILED");
    assert.deepEqual([a.mail.messages.length, await ctx.used(t)], [sent, sent]);
    assert.equal(io.log.split("[email-automation] run failed").length - 1, 1);
    assert.equal(await a.reported(), 1);
  });
}

automationTest("a forward branch picks the email, and internal keys don't reach it", async (ctx, a) => {
  const t = await a.seed(1, { sequence: (one, two) => [branch(1, 2), send(one), send(two)], context: { plan: "free" } });
  await ctx.db.emailTemplate.update({ where: { id: t.sequence.templates[1].id }, data: { htmlBody: "[{{_next.at}}{{_next}}]{{plan}}" } });
  await a.start();
  await a.settle(t);
  assert.deepEqual(a.mail.messages.map((m) => m.subject), [STEP_TWO]);
  assert.match(a.mail.messages[0].body, /\[\]free/);
});

// ---- A write that fails after the send ----------------------------------

async function failWriting(ctx, table, event, when, times) {
  await ctx.db.$executeRawUnsafe(`CREATE SEQUENCE injected_failures`);
  await ctx.db.$executeRawUnsafe(`CREATE FUNCTION inject_failure() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF ${when} THEN
        IF nextval('injected_failures') <= ${times} THEN RAISE EXCEPTION 'injected'; END IF;
      END IF;
      RETURN NEW;
    END $$`);
  await ctx.db.$executeRawUnsafe(
    `CREATE TRIGGER inject_failure BEFORE ${event} ON "${table}" FOR EACH ROW EXECUTE FUNCTION inject_failure()`,
  );
}

for (const [what, table, event, when] of [
  ["the log row", "EmailLog", "INSERT", `NEW.status = 'SENT'`],
  ["the run's next step", "EmailAutomationRun", "UPDATE", `NEW."currentStep" > OLD."currentStep"`],
]) {
  automationTest(`writing ${what} fails twice after the send, then works`, async (ctx, a) => {
    const t = await a.seed(1);
    await failWriting(ctx, table, event, when, 2);
    await a.start();
    await a.settle(t);
    await a.check(t, ["sent"]);
  });

  automationTest(`writing ${what} always fails after the send: nothing half saved, then unknown`, async (ctx, a) => {
    const t = await a.seed(1);
    await failWriting(ctx, table, event, when, 1_000_000);
    await a.start();
    await waitFor("the send", () => a.mail.messages.length === 1);
    await a.quiet();
    assert.deepEqual(
      [(await a.attempts(t)).map((x) => x.state), (await a.run(t)).currentStep, await a.logs(t)],
      [["CLAIMED"], 0, []],
      "a part of the result was kept",
    );
    await a.settle(t);
    await a.check(t, ["unknown"]);
  });
}

// ---- SIGTERM ------------------------------------------------------------

for (const [what, answerAfter, outcome, limit] of [
  ["answered two seconds later", 2_000, "sent", 12_000],
  ["never answered", null, "unknown", 25_000],
]) {
  automationTest(`SIGTERM with a send ${what}: saved as ${outcome}, the others sent once`, async (ctx, a) => {
    const t = await a.seed(3);
    a.mail.holdIf = (_m, n) => n === 1;
    // The socket's own limit is out of the way: only the shutdown can cut this send.
    const io = await a.start(answerAfter ? {} : { REPEAT_SMTP_TIMEOUT_MS: "60000" });
    await waitFor("the held message", () => a.mail.held.length === 1);
    const ending = io.terminate();
    if (answerAfter) {
      await sleep(answerAfter);
      a.mail.release();
    }
    const end = await ending;
    assert.deepEqual([end.code, end.signal], [0, null], "exit");
    assert.ok(end.ms < limit, `took ${end.ms} ms to exit`);
    assert.equal((await a.attempts(t))[0].state, outcome === "sent" ? "ACCEPTED" : "UNKNOWN", "saved before exit");
    assert.equal((await a.run(t)).status, outcome === "sent" ? "RUNNING" : "UNKNOWN");
    assert.equal(await a.queue.getActiveCount(), 0, "a job was left to stall");
    assert.equal(a.mail.messages.length, 1, "a send was started while stopping");
    a.mail.release();
    await a.start();
    await a.settle(t);
    await a.check(t, [outcome, "sent", "sent"]);
  });
}

// ---- The trigger and other organisations (criteria 13, 14) --------------

automationTest("a finished campaign has no address for its trigger: no run", async (ctx, a) => {
  const c = campaigns(ctx);
  const campaign = await c.seed(1);
  await ctx.db.emailAutomation.create({
    data: { organizationId: campaign.orgId, name: "after", trigger: "CAMPAIGN_COMPLETE", active: true, sequence: [wait(0)] },
  });
  const io = await a.start({ REPEAT_CAMPAIGNS: "1" });
  await c.act(campaign, "send");
  await waitFor("the trigger", () => io.log.includes("automation trigger CAMPAIGN_COMPLETE: no usable address"));
  assert.equal(await ctx.db.emailAutomationRun.count({ where: { organizationId: campaign.orgId } }), 0);
  assert.equal(a.mail.messages.length, 0);
});

automationTest("another organisation's template, opt-out and requests change and show nothing", async (ctx, a) => {
  const one = await a.seed(3);
  const two = await a.seed(1);
  // A's second step points at B's template; B opts A's person out.
  await ctx.db.emailAutomation.update({
    where: { id: one.sequence.id },
    data: { sequence: [send(one.sequence.templates[0].id), send(two.sequence.templates[1].id)] },
  });
  await ctx.db.emailTemplate.update({ where: { id: one.sequence.templates[0].id }, data: { htmlBody: "[{{company}}]" } });
  await ctx.db.emailAutomationRun.update({ where: { id: two.recipients[0].id }, data: { status: "PAUSED" } });
  await ctx.optOut(one.emails[0], two.orgId);
  a.mail.status = (m) => (m.to === one.emails[1] ? "cut" : 250);
  a.mail.rcpt = (to) => (to === one.emails[2] ? 550 : 250);
  const beforeB = [await a.run(two), await ctx.used(two)];
  await a.start();
  await a.settle(one);
  assert.deepEqual((await a.runs(one)).map((r) => r.status), ["COMPLETED", "UNKNOWN", "FAILED"]);
  assert.deepEqual(a.mail.messages.map((m) => m.subject), [STEP_ONE, STEP_ONE], "B's template was sent");
  assert.ok(a.mail.messages.every((m) => m.body.includes("[]")));
  assert.deepEqual([await a.run(two), await ctx.used(two)], beforeB);

  const list = async (t) => {
    const res = await ctx.api(t, "/api/email-marketing/automations");
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return res.body.items.map((i) => [i.id, i.unknownCount, i.unknownPeople, i.failedCount]);
  };
  assert.deepEqual(await list(one), [[one.sequence.id, 1, [one.emails[1]], 1]]);
  assert.deepEqual(await list(two), [[two.sequence.id, 0, [], 0]]);

  const patch = (t, path, body) => ctx.api(t, `/api/email-marketing/automations/${path}`, { method: "PATCH", body });
  assert.equal((await patch(two, `${one.sequence.id}/activate`, { active: false })).status, 404);
  assert.equal((await patch(two, one.sequence.id, { name: "mine" })).status, 404);
  const own = await ctx.db.emailAutomation.findUnique({ where: { id: one.sequence.id } });
  assert.deepEqual([own.active, own.name], [true, "follow up"]);
  const back = await patch(two, two.sequence.id, { sequence: [send(two.sequence.templates[0].id), { ...branch(0, 0), condition: { field: "tag", op: "=", value: "pro" } }] });
  assert.equal(back.status, 400, "a branch pointing back was saved");
});

// Steps are told apart by their place in the sequence, so a saved change that
// moves them would repeat an email. It is refused while a run is under way.
test("automation: steps added in front while a run waits: refused, no email is repeated", async (ctx) => {
  const a = await automations(ctx);
  const t = await a.seed(1, WAITS);
  const [one, two] = t.sequence.templates.map((x) => x.id);
  await a.start();
  await waitFor("the wait", async () => (await a.run(t)).currentStep === 2);
  // A welcome email and a wait are put in front of what is there.
  const res = await ctx.api(t, `/api/email-marketing/automations/${t.sequence.id}`, {
    method: "PATCH",
    body: { sequence: [send(two), wait(1), send(one), wait(3), send(two)] },
  });
  assert.equal(res.status, 409, JSON.stringify(res.body));
  await a.pass(3 * DAY + MINUTE);
  await a.quiet();
  a.nobodyTwice();
});

// ---- Switching off, contacts, turns (CAL-201) ----------------------------

const BASE = "/api/email-marketing/automations";
/** For a promise awaited later: a case that fails first must not end the whole check. */
const later = (promise) => (promise.catch(() => {}), promise);
const turn = async (ctx, t, active, id = t.sequence.id) => {
  const res = await ctx.api(t, `${BASE}/${id}/activate`, { method: "PATCH", body: { active } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
};
const listed = async (ctx, t) => {
  const res = await ctx.api(t, BASE);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body;
};
const statusesOf = async (ctx, orgId) =>
  (await ctx.db.emailAutomationRun.findMany({ where: { organizationId: orgId }, orderBy: { triggeredAt: "asc" } })).map(
    (r) => r.status,
  );
const newContact = (ctx, orgId) =>
  ctx.db.contact.create({ data: { organizationId: orgId, businessName: "Acme", phone: "+12025550142" } });
/** A month goes by, with the timer running: nothing more reaches the mail server. */
const nothingMore = async (a, io) => {
  const before = a.mail.messages.length;
  await a.pass(30 * DAY);
  await io.sweptAgain();
  await a.quiet();
  assert.equal(a.mail.messages.length, before, "an email was sent afterwards");
};
/** Updates or inserts of runs wait, while the returned lock is held. */
async function holdRunWrites(ctx, event, when = "true") {
  await ctx.db.$executeRawUnsafe(`CREATE FUNCTION hold_201() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF ${when} THEN PERFORM pg_advisory_xact_lock(201); END IF;
      RETURN NEW;
    END $$`);
  await ctx.db.$executeRawUnsafe(
    `CREATE TRIGGER hold_201 BEFORE ${event} ON "EmailAutomationRun" FOR EACH ROW EXECUTE FUNCTION hold_201()`,
  );
  return ctx.lockWith((tx) => tx.$queryRawUnsafe("SELECT pg_advisory_xact_lock(201)::text"));
}

automationTest("off while the mail server holds the message: that one arrives, nothing after it", async (ctx, a) => {
  const t = await a.seed(3);
  a.mail.holdIf = () => true;
  const io = await a.start();
  await waitFor("the held message", () => a.mail.held.length === 1);
  await turn(ctx, t, false); // answers while the send is still under way
  assert.deepEqual(await statusesOf(ctx, t.orgId), ["CANCELED", "CANCELED", "CANCELED"]);
  await turn(ctx, t, true);
  a.mail.release();
  await ctx.noOpenClaim(t);
  await a.quiet();
  await nothingMore(a, io);
  assert.equal(a.mail.messages.length, 1);
  assert.deepEqual([await a.logs(t), (await a.run(t)).status, (await a.run(t)).currentStep], [["SENT"], "CANCELED", 0]);
  assert.deepEqual([(await ctx.attempts(t)).map((x) => x.state), await ctx.used(t)], [["ACCEPTED"], 1]);
});

automationTest("off while the mail server holds the message, then no answer: UNKNOWN, on the page", async (ctx, a) => {
  const t = await a.seed(1);
  a.mail.holdIf = () => true;
  const io = await a.start();
  await waitFor("the held message", () => a.mail.held.length === 1);
  await turn(ctx, t, false);
  a.mail.status = () => "cut";
  a.mail.release();
  await waitFor("the run to say unknown", async () => (await a.run(t)).status === "UNKNOWN");
  const [item] = (await listed(ctx, t)).items;
  assert.deepEqual([item.unknownCount, item.unknownPeople, item.partwayCount], [1, t.emails, 0]);
  await turn(ctx, t, true);
  await nothingMore(a, io);
  assert.equal(a.mail.messages.length, 1);
});

automationTest("off after a kill while the mail server held the message: UNKNOWN, on the page", async (ctx, a) => {
  const t = await a.seed(1);
  a.mail.holdIf = () => true;
  const first = await a.start();
  await waitFor("the held message", () => a.mail.held.length === 1);
  await first.kill();
  a.mail.release();
  const io = await a.start();
  await turn(ctx, t, false);
  assert.equal((await a.run(t)).status, "CANCELED", "the claim is still open");
  await a.pass(3 * MINUTE);
  await waitFor("the run to say unknown", async () => (await a.run(t)).status === "UNKNOWN");
  const [item] = (await listed(ctx, t)).items;
  assert.deepEqual([item.unknownCount, item.unknownPeople], [1, t.emails]);
  assert.deepEqual((await ctx.attempts(t)).map((x) => x.state), ["UNKNOWN"]);
  await turn(ctx, t, true);
  await nothingMore(a, io);
  assert.equal(a.mail.messages.length, 1);
});

automationTest("off and on while two processes hold a message each: two arrive, no other", async (ctx, a) => {
  const t = await a.seed(10);
  a.mail.holdIf = () => true;
  const io = await a.start();
  await a.start({}, ctx.ports.io2);
  await waitFor("both held messages", () => a.mail.held.length === 2);
  await turn(ctx, t, false);
  await turn(ctx, t, true);
  a.mail.release();
  await ctx.noOpenClaim(t);
  await a.quiet();
  await nothingMore(a, io);
  assert.equal(a.mail.messages.length, 2);
  assert.deepEqual(await statusesOf(ctx, t.orgId), Array(10).fill("CANCELED"));
  assert.deepEqual([(await ctx.attempts(t)).map((x) => x.state), await ctx.used(t)], [["ACCEPTED", "ACCEPTED"], 2]);
});

automationTest("off and on in the middle of the work of two processes: at most one more email each", async (ctx, a) => {
  const t = await a.seed(60);
  const env = { REPEAT_AUTOMATION_CONCURRENCY: "4" };
  const io = await a.start(env);
  await a.start(env, ctx.ports.io2);
  await waitFor("some emails", () => a.mail.messages.length >= 5);
  await turn(ctx, t, false);
  const atOff = a.mail.messages.length;
  await turn(ctx, t, true);
  await ctx.noOpenClaim(t);
  await a.quiet();
  await nothingMore(a, io);
  // Only a send already past its claim can arrive: one for each of the 8 jobs.
  assert.ok(a.mail.messages.length <= atOff + 8, `${atOff} at off, ${a.mail.messages.length} at the end`);
  a.nobodyTwice();
  const left = (await statusesOf(ctx, t.orgId)).filter((s) => s !== "CANCELED" && s !== "COMPLETED");
  assert.deepEqual(left, []);
  assert.equal(await ctx.used(t), a.mail.messages.length);
});

// The trigger against switching off, in both orders.

automationTest("a trigger, and off while it is creating its run: the run is stopped", async (ctx, a) => {
  const t = await a.seed(1);
  await ctx.db.emailAutomationRun.deleteMany({ where: { organizationId: t.orgId } });
  const unlock = await holdRunWrites(ctx, "INSERT");
  const io = await a.start();
  ctx.private("new@prospect.test");
  const triggered = later(io.trigger(t.orgId, "DEAL_WON", { email: "new@prospect.test" }));
  await ctx.someoneWaits(1);
  const off = later(turn(ctx, t, false));
  await ctx.someoneWaits(2);
  await unlock();
  assert.equal((await triggered).error, undefined);
  await off;
  await turn(ctx, t, true);
  assert.deepEqual(await statusesOf(ctx, t.orgId), ["CANCELED"]);
  await nothingMore(a, io);
  const audit = await ctx.db.auditLog.findFirst({ where: { entityId: t.sequence.id }, orderBy: { createdAt: "asc" } });
  assert.equal(audit.metadata.diff.stoppedRuns, 1);
});

automationTest("off, and a trigger while the switch-off is under way: no run", async (ctx, a) => {
  const t = await a.seed(1);
  await ctx.db.emailAutomationRun.updateMany({ where: { organizationId: t.orgId }, data: { status: "PAUSED" } });
  const unlock = await holdRunWrites(ctx, "UPDATE");
  const io = await a.start();
  ctx.private("new@prospect.test");
  const off = later(turn(ctx, t, false));
  await ctx.someoneWaits(1);
  const triggered = later(io.trigger(t.orgId, "DEAL_WON", { email: "new@prospect.test" }));
  await ctx.someoneWaits(2);
  await unlock();
  await off;
  assert.equal((await triggered).error, undefined);
  await turn(ctx, t, true);
  assert.deepEqual(await statusesOf(ctx, t.orgId), ["CANCELED"]);
  await nothingMore(a, io);
  assert.equal(a.mail.messages.length, 0);
});

/** Two automations of one trigger; the first takes `ms` to be switched off. */
async function slowSwitchOff(ctx, a, ms) {
  const t = await a.seed(1);
  await ctx.db.emailAutomationRun.updateMany({ where: { organizationId: t.orgId }, data: { status: "PAUSED" } });
  const other = await ctx.db.emailAutomation.create({
    data: { organizationId: t.orgId, name: "other", trigger: "DEAL_WON", active: true, sequence: [wait(3)] },
  });
  const unlock = await holdRunWrites(ctx, "UPDATE", `NEW.status = 'CANCELED'`);
  const io = await a.start();
  ctx.private("new@prospect.test");
  const off = later(turn(ctx, t, false));
  await ctx.someoneWaits(1);
  const triggered = later(io.trigger(t.orgId, "DEAL_WON", { email: "new@prospect.test" }));
  await ctx.someoneWaits(2);
  await sleep(ms);
  await unlock();
  await off;
  const { error } = await triggered;
  const runs = await ctx.db.emailAutomationRun.findMany({ where: { organizationId: t.orgId } });
  return { t, error, of: (id) => runs.filter((r) => r.automationId === id).map((r) => r.status), other };
}

automationTest("a trigger waiting on a switch-off of a few seconds: no run there, one for the other", async (ctx, a) => {
  const { t, error, of, other } = await slowSwitchOff(ctx, a, 2_000);
  assert.deepEqual([error, of(t.sequence.id), of(other.id)], [undefined, ["CANCELED"], ["RUNNING"]]);
});

automationTest("a trigger waiting on a switch-off of 7 seconds: nothing for the switched-off one", async (ctx, a) => {
  const { t, of } = await slowSwitchOff(ctx, a, 7_000);
  assert.deepEqual(of(t.sequence.id), ["CANCELED"]);
});

// The wait counts against the time limit of enqueueAutomationRun's transaction.
test("automation: a switch-off of 7 seconds doesn't cost another automation its run", async (ctx) => {
  const { error, of, other } = await slowSwitchOff(ctx, await automations(ctx), 7_000);
  assert.deepEqual([error, of(other.id)], [undefined, ["RUNNING"]]);
});

// publicContext cuts at 500 UTF-16 units, and Prisma refuses half an emoji.
test("automation: a trigger's long text cut inside an emoji still makes a run", async (ctx) => {
  const a = await automations(ctx);
  const t = await a.seed(1);
  await ctx.db.emailAutomationRun.deleteMany({ where: { organizationId: t.orgId } });
  const io = await a.start();
  ctx.private("new@prospect.test");
  const { error } = await io.trigger(t.orgId, "DEAL_WON", {
    email: "new@prospect.test",
    data: { note: `${"x".repeat(499)}\u{1F600}` },
  });
  assert.equal(error, undefined);
  await waitFor("the emails", () => a.mail.messages.length === 2);
});

// Taking turns (criterion 6) and which runs are queued.

/** An organisation whose `n` runs are due since `ago`. */
async function manyDue(ctx, a, n, ago) {
  const t = await a.seed(1);
  const [first] = t.recipients;
  await ctx.db.emailAutomationRun.delete({ where: { id: first.id } });
  const emails = Array.from({ length: n }, (_v, i) => `bulk${i}-${t.orgId.slice(-6)}@prospect.test`);
  emails.forEach(ctx.private);
  await ctx.db.emailAutomationRun.createMany({
    data: emails.map((email, i) => ({
      organizationId: t.orgId,
      automationId: t.sequence.id,
      status: "RUNNING",
      context: { email, _next: { at: Date.now() - ago - (n - i), tries: 0 } },
    })),
  });
  return t;
}

automationTest("600 due runs of one organisation: another's email is among the first few", async (ctx, a) => {
  await manyDue(ctx, a, 600, 60 * MINUTE);
  const early = await a.seed(1); // due after all 600
  const late = await a.seed(1);
  await ctx.db.emailAutomationRun.update({
    where: { id: late.recipients[0].id },
    data: { context: { email: late.emails[0], _next: { at: Date.now() + DAY, tries: 0 } } },
  });
  a.mail.holdIf = (_m, n) => n === 1;
  const io = await a.start();
  await waitFor("the held message", () => a.mail.held.length === 1);
  await waitFor("the queue to fill", async () => {
    const counts = await a.queue.getJobCounts("waiting", "prioritized");
    return counts.waiting + counts.prioritized >= 499;
  });
  // Comes due when the others are already queued: only its priority can put it in front.
  await ctx.db.emailAutomationRun.update({
    where: { id: late.recipients[0].id },
    data: { context: { email: late.emails[0], _next: { at: Date.now() - 1, tries: 0 } } },
  });
  await waitFor("its job", () => a.queue.getJob(`tick-${late.recipients[0].id}-0`));
  a.mail.release();
  const at = (t) => a.mail.messages.findIndex((m) => m.to === t.emails[0]);
  await waitFor("both emails", () => at(early) >= 0 && at(late) >= 0);
  assert.ok(at(early) < 4, `the one due from the start was number ${at(early) + 1}`);
  assert.ok(at(late) < 6, `the one that came later was number ${at(late) + 1}`);
});

automationTest("a time with decimals is taken; bad and future times are never queued", async (ctx, a) => {
  const t = await a.seed(1, { sequence: (one) => [send(one)] });
  const make = async (context) =>
    (await ctx.db.emailAutomationRun.create({
      data: { organizationId: t.orgId, automationId: t.sequence.id, status: "RUNNING", context },
    })).id;
  const other = await a.seed(1, { sequence: (one) => [send(one)] });
  const email = "odd@prospect.test";
  ctx.private(email);
  const never = [];
  for (const context of [
    { email, _next: { at: "soon", tries: 0 } },
    { email, _next: { at: "1", tries: 0 } },
    { email, _next: { at: null, tries: 0 } },
    { email, _next: { at: { ms: 1 }, tries: 0 } },
    { email, _next: { at: [1], tries: 0 } },
    { email, _next: { tries: 0 } },
    { email, _next: "now" },
    { email },
    [email],
    "text",
    { email, _next: { at: Date.now() + 60 * MINUTE, tries: 0 } },
    { email, _next: { at: Date.now() + 60 * MINUTE + 0.25, tries: 0 } },
    { email, _next: { at: 1e300, tries: 0 } },
  ]) {
    never.push(await make(context));
  }
  const decimal = "decimal@prospect.test";
  ctx.private(decimal);
  const id = await make({ email: decimal, _next: { at: Date.now() - 1000 + 1 / 7, tries: 0 } });
  // The mail server holds the first message, so that what is queued stays to be seen.
  a.mail.holdIf = (_m, n) => n === 1;
  const io = await a.start();
  await waitFor("the held message", () => a.mail.held.length === 1);
  await io.sweptAgain();
  const queued = await Promise.all(never.map((run) => a.queue.getJob(`tick-${run}-0`)));
  assert.deepEqual(queued.map((job) => !!job), never.map(() => false), "queued without being due");
  a.mail.release();
  await waitFor("the decimal run", async () =>
    (await ctx.db.emailAutomationRun.findUnique({ where: { id } })).status === "COMPLETED");
  await waitFor("the other organisation's", async () => (await a.run(other)).status === "COMPLETED");
  assert.equal(a.mail.messages.length, 3);
});

// The claim looks once more: `after-take` is after the worker's checks, before the claim.

for (const [what, change] of [
  ["its contact is deleted", (ctx, t, contact) => ctx.db.contact.delete({ where: { id: contact.id } })],
  ["its automation is off", (ctx, t) => ctx.db.emailAutomation.update({ where: { id: t.sequence.id }, data: { active: false } })],
  ["its automation is deleted", (ctx, t) => ctx.db.emailAutomation.update({ where: { id: t.sequence.id }, data: { deletedAt: new Date() } })],
]) {
  automationTest(`${what} between the check and the claim: nothing claimed, then CANCELED`, async (ctx, a) => {
    const t = await a.seed(1);
    const contact = await newContact(ctx, t.orgId);
    await ctx.db.emailAutomationRun.update({
      where: { id: t.recipients[0].id },
      data: { contactId: contact.id, context: { email: t.emails[0], contactId: contact.id, _next: { at: Date.now() - 1_000, tries: 0 } } },
    });
    const io = await a.start({ REPEAT_HOLD: "after-take:1" });
    await io.reached();
    await change(ctx, t, contact);
    io.release();
    await a.quiet();
    await a.untouched(t);
    assert.deepEqual(await ctx.attempts(t), [], "claimed");
    await a.pass(61 * MINUTE);
    await waitFor("the run to stop", async () => (await a.run(t)).status === "CANCELED");
    await a.untouched(t);
  });
}

automationTest("a contact deleted during a wait: the next email isn't sent", async (ctx, a) => {
  const t = await a.seed(2, WAITS);
  const contact = await newContact(ctx, t.orgId);
  await ctx.db.emailAutomationRun.update({
    where: { id: t.recipients[0].id },
    data: { contactId: contact.id, context: { email: t.emails[0], contactId: contact.id, _next: { at: Date.now() - 5_000, tries: 0 } } },
  });
  const io = await a.start();
  await waitFor("both waits", async () => (await a.runs(t)).every((r) => r.currentStep === 2));
  await ctx.db.contact.delete({ where: { id: contact.id } });
  assert.equal((await a.run(t)).contactId, null, "the database kept the contact");
  await a.pass(3 * DAY + MINUTE);
  await a.quiet();
  assert.deepEqual(await statusesOf(ctx, t.orgId), ["CANCELED", "COMPLETED"]);
  assert.deepEqual([a.got(t, 0, STEP_TWO), a.got(t, 1, STEP_TWO)], [0, 1]);
  await nothingMore(a, io);
});

automationTest("another organisation's contact stops the run", async (ctx, a) => {
  const one = await a.seed(1);
  const two = await a.seed(1);
  const contact = await newContact(ctx, two.orgId);
  await ctx.db.emailAutomationRun.update({ where: { id: one.recipients[0].id }, data: { contactId: contact.id } });
  await a.start();
  await a.settle(one);
  await a.settle(two);
  assert.deepEqual([(await a.run(one)).status, (await a.run(two)).status], ["CANCELED", "COMPLETED"]);
  assert.deepEqual([(await ctx.attempts(one)).length, await ctx.used(one), await a.logs(one)], [0, 0, []]);
  assert.deepEqual([...new Set(a.mail.messages.map((m) => m.to))], two.emails);
});

// The page's count, and another organisation.

automationTest("the count of people partway, per organisation, and no way in for another", async (ctx, a) => {
  const one = await a.seed(2, { sequence: (x) => [wait(3), send(x)] });
  const two = await a.seed(1, { sequence: (x) => [wait(3), send(x)] });
  const contact = await newContact(ctx, one.orgId);
  const gone = await ctx.db.contact.create({ data: { organizationId: one.orgId, businessName: "Gone", phone: "+12025550143" } });
  const second = await ctx.db.emailAutomation.create({
    data: { organizationId: one.orgId, name: "second", trigger: "DEAL_WON", active: true, sequence: [wait(3)] },
  });
  const au = one.sequence.id;
  const add = async (automationId, email, status = "RUNNING", contactId = null) => {
    ctx.private(email);
    return ctx.db.emailAutomationRun.create({
      data: {
        organizationId: one.orgId,
        automationId,
        status,
        contactId,
        context: { email, contactId, _next: { at: Date.now() + DAY, tries: 0 } },
      },
    });
  };
  await add(au, one.emails[0].toUpperCase()); // the same person again
  await add(au, "with-contact@prospect.test", "RUNNING", contact.id);
  await add(au, "gone@prospect.test", "RUNNING", gone.id);
  for (const status of ["COMPLETED", "FAILED", "UNKNOWN", "CANCELED", "PAUSED"]) {
    await add(au, `${status.toLowerCase()}@prospect.test`, status);
  }
  await add(second.id, one.emails[0]);
  await ctx.db.contact.delete({ where: { id: gone.id } });
  await a.start();

  const counts = async (t) => Object.fromEntries((await listed(ctx, t)).items.map((i) => [i.id, i.partwayCount]));
  assert.equal((await listed(ctx, one)).available, true);
  assert.deepEqual(await counts(one), { [au]: 3, [second.id]: 1 });
  assert.deepEqual(await counts(two), { [two.sequence.id]: 1 });

  const before = await ctx.db.emailAutomationRun.findMany({ where: { organizationId: one.orgId }, orderBy: { id: "asc" } });
  for (const [path, body] of [[`${au}/activate`, { active: false }], [au, { active: false }]]) {
    const res = await ctx.api(two, `${BASE}/${path}`, { method: "PATCH", body });
    assert.deepEqual([res.status, res.body], [404, { error: "not_found" }]);
  }
  assert.equal((await ctx.db.emailAutomation.findUnique({ where: { id: au } })).active, true);
  const after = await ctx.db.emailAutomationRun.findMany({ where: { organizationId: one.orgId }, orderBy: { id: "asc" } });
  assert.deepEqual(after.map((r) => r.status), before.map((r) => r.status));

  await turn(ctx, one, false);
  assert.deepEqual(await counts(one), { [au]: 0, [second.id]: 1 });
  assert.deepEqual(await counts(two), { [two.sequence.id]: 1 });
  assert.equal((await a.run(two)).status, "RUNNING");
  const left = (await statusesOf(ctx, one.orgId)).filter((s) => s === "RUNNING" || s === "PAUSED");
  assert.deepEqual(left, ["RUNNING"], "only the other automation's");
});

// The third sweep statement (D-012).

automationTest("timer: a stopped run whose email is unknown says so, and no other run changes", async (ctx, a) => {
  const t = await a.seed(1);
  const stranger = await a.seed(1);
  await ctx.db.emailAutomationRun.deleteMany({});
  const cases201 = [
    ["cancelled", { status: "CANCELED" }, {}, "UNKNOWN"],
    ["paused", { status: "PAUSED" }, {}, "UNKNOWN"],
    ["a later step", { status: "CANCELED", currentStep: 1 }, { step: 1 }, "UNKNOWN"],
    ["an earlier step's email", { status: "CANCELED", currentStep: 1 }, {}, "CANCELED"],
    ["accepted", { status: "CANCELED" }, { state: "ACCEPTED" }, "CANCELED"],
    ["released", { status: "CANCELED" }, { state: "RELEASED" }, "CANCELED"],
    ["claimed just now", { status: "CANCELED" }, { state: "CLAIMED" }, "CANCELED"],
    ["over a week old", { status: "CANCELED" }, { age: 8 * DAY }, "CANCELED"],
    ["another organisation's attempt", { status: "CANCELED" }, { org: stranger.orgId }, "CANCELED"],
    ["completed", { status: "COMPLETED" }, {}, "COMPLETED"],
    ["failed", { status: "FAILED" }, {}, "FAILED"],
    ["still running", { status: "RUNNING" }, {}, "RUNNING"],
  ];
  const ids = [];
  for (const [i, [, run, attempt]] of cases201.entries()) {
    const email = `case${i}@prospect.test`;
    ctx.private(email);
    const { id } = await ctx.db.emailAutomationRun.create({
      data: {
        organizationId: t.orgId,
        automationId: t.sequence.id,
        context: { email, _next: { at: Date.now() + DAY, tries: 0 } },
        ...run,
      },
    });
    ids.push(id);
    await ctx.db.contactAttempt.create({
      data: {
        organizationId: attempt.org ?? t.orgId,
        channel: "EMAIL",
        destination: email,
        stepKey: `automation:${id}:${attempt.step ?? 0}`,
        recipientId: id,
        state: attempt.state ?? "UNKNOWN",
        units: 1,
        claimedAt: new Date(Date.now() - (attempt.age ?? 0)),
      },
    });
  }
  const io = await a.start();
  await io.sweptAgain();
  const now = await ctx.db.emailAutomationRun.findMany({ where: { organizationId: t.orgId } });
  assert.deepEqual(
    cases201.map(([name], i) => [name, now.find((r) => r.id === ids[i]).status]),
    cases201.map(([name, , , expected]) => [name, expected]),
  );
  assert.equal(a.mail.messages.length, 0);
});

automationTest("an organisation deleted while its message is out: nothing more; unknown ones say so", async (ctx, a) => {
  const t = await a.seed(3);
  a.mail.holdIf = () => true;
  const io = await a.start();
  await waitFor("the held message", () => a.mail.held.length === 1);
  // What crm-service's deletion stores first (orgDeletion.ts, markAndStop).
  await ctx.db.organization.update({ where: { id: t.orgId }, data: { gdprDeletedAt: new Date() } });
  await ctx.db.emailAutomation.updateMany({ where: { organizationId: t.orgId }, data: { active: false } });
  await ctx.db.emailAutomationRun.updateMany({ where: { organizationId: t.orgId, status: "RUNNING" }, data: { status: "CANCELED" } });
  a.mail.status = () => "cut";
  a.mail.release();
  await waitFor("the run to say unknown", async () => (await a.run(t)).status === "UNKNOWN");
  await io.sweptAgain();
  await a.quiet();
  assert.deepEqual(await statusesOf(ctx, t.orgId), ["UNKNOWN", "CANCELED", "CANCELED"]);
  // Then the erasure removes the claims.
  await ctx.db.contactAttempt.deleteMany({ where: { organizationId: t.orgId } });
  await nothingMore(a, io);
  assert.deepEqual(await statusesOf(ctx, t.orgId), ["UNKNOWN", "CANCELED", "CANCELED"]);
  assert.equal(a.mail.messages.length, 1);
});

automationTest("paused runs of a suspended organisation are stopped by off, for good", async (ctx, a) => {
  const t = await a.seed(2);
  await ctx.db.organization.update({ where: { id: t.orgId }, data: { status: "SUSPENDED" } });
  const io = await a.start();
  await waitFor("the runs to be paused", async () => (await a.runs(t)).every((r) => r.status === "PAUSED"));
  await ctx.db.organization.update({ where: { id: t.orgId }, data: { status: "ACTIVE" } });
  await turn(ctx, t, false);
  await turn(ctx, t, true);
  assert.deepEqual(await statusesOf(ctx, t.orgId), ["CANCELED", "CANCELED"]);
  await nothingMore(a, io);
  await a.untouched(t);
});

// Size and the 12th try (criteria 1, 8).

/** 2,001 tags with 500 characters each: just over a million. */
const TOO_LARGE = "{{v}}".repeat(2_001);

automationTest("an email too large when built: FAILED on the first try, nothing claimed or reported", async (ctx, a) => {
  const t = await a.seed(1, { context: { v: "x".repeat(500) } });
  await ctx.db.emailTemplate.update({ where: { id: t.sequence.templates[0].id }, data: { htmlBody: TOO_LARGE } });
  await a.start();
  await waitFor("the run to fail", async () => (await a.run(t)).status === "FAILED");
  assert.equal((await a.next(t)).tries, 1);
  assert.equal(await a.reported(), 0);
  await a.untouched(t);
});

automationTest("too large after a try that may have sent: UNKNOWN, one message", async (ctx, a) => {
  const t = await a.seed(1, { context: { v: "x".repeat(500) } });
  const first = await a.start({ REPEAT_HOLD: "after-answer:1" });
  await first.reached();
  await first.kill();
  await ctx.db.emailTemplate.update({ where: { id: t.sequence.templates[0].id }, data: { htmlBody: TOO_LARGE } });
  await a.start();
  await a.settle(t);
  assert.deepEqual([(await a.run(t)).status, a.mail.messages.length], ["UNKNOWN", 1]);
  assert.deepEqual((await ctx.attempts(t)).map((x) => x.state), ["UNKNOWN"]);
});

automationTest("sent on the 12th try but never saved: not FAILED, UNKNOWN in the end, one email", async (ctx, a) => {
  const t = await a.seed(1);
  await ctx.db.emailAutomationRun.update({
    where: { id: t.recipients[0].id },
    data: { context: { email: t.emails[0], _next: { at: Date.now() - 1_000, tries: 11 } } },
  });
  await failWriting(ctx, "EmailLog", "INSERT", `NEW.status = 'SENT'`, 1_000_000);
  const io = await a.start();
  await waitFor("the send", () => a.mail.messages.length === 1);
  await a.quiet();
  assert.deepEqual([(await a.run(t)).status, (await a.next(t)).tries], ["RUNNING", 12]);
  await a.settle(t);
  assert.equal((await a.run(t)).status, "UNKNOWN");
  assert.equal(await a.reported(), 0, "reported as failed");
  await a.check(t, ["unknown"]);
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
  if (!queue.length) refuse("REPEAT_ONLY matches no case");
  const failures = [];
  const started = Date.now();

  async function worker(slot) {
    for (let next = queue.shift(); next; next = queue.shift()) {
      const at = Date.now();
      const took = () => `${((Date.now() - at) / 1000).toFixed(1)}s`;
      let ctx;
      let timer;
      try {
        ctx = await makeContext(slot, next.index, admin);
        await Promise.race([
          next.run(ctx),
          new Promise((_r, reject) => (timer = setTimeout(() => reject(new Error("case timed out")), CASE_TIMEOUT_MS))),
        ]);
        assert.deepEqual(ctx.outsideHosts(), [], "tried to reach another machine");
        ctx.assertNothingPrivateLogged();
        if (next.known) {
          failures.push(next.name);
          console.log(`FIXED ${next.name}: passes now, so make it an ordinary case`);
        } else {
          console.log(`ok    ${next.name} (${took()})`);
        }
      } catch (err) {
        if (next.known) {
          console.log(`KNOWN FAILURE  ${next.name}: ${err.message}`);
          continue;
        }
        failures.push(next.name);
        console.log(`FAIL  ${next.name} (${took()})\n${err.stack}`);
        if (ctx) console.log(`${ctx.logs()}\nrequests to Resend: ${ctx.tally()}`);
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

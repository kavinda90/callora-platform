// CAL-169: loaded with `node --require` into the built `io` bundle by
// tests/integration/repeat-emails.check.mjs, and by nothing else. It sends
// Resend's host to a fake on this machine, refuses every other outside host,
// shortens timers, and holds the process at named points so it can be killed there.
"use strict";

const net = require("node:net");
const path = require("node:path");
const Module = require("node:module");

const VENDOR_PORT = Number(process.env.REPEAT_VENDOR_PORT);
if (!VENDOR_PORT || !process.send) throw new Error("repeat-emails preload: test use only");

const tell = (message) => process.connected && process.send(message);

// ---- Hold points: "before-claim:2", "before-vendor:1", "after-answer:1" ---
const [holdPoint, holdAt] = (process.env.REPEAT_HOLD ?? "").split(":");
const seen = {};
let release;
const released = new Promise((resolve) => (release = resolve));
process.on("message", (m) => m === "release" && release());
process.channel?.unref();

/** A promise to wait on if this is the Nth time at the held point, else null. */
function hold(point) {
  seen[point] = (seen[point] ?? 0) + 1;
  if (point !== holdPoint || seen[point] !== Number(holdAt)) return null;
  tell({ held: point });
  return released;
}

// ---- The automation trigger (CAL-201) -------------------------------------
// No caller passes an address yet, so the check calls it in this process.
process.on("message", async (m) => {
  if (!m?.trigger) return;
  const routes = require(
    path.join(path.dirname(process.argv[1]), "../../../services/notification-service/dist/routes/emailMarketing.js"),
  );
  try {
    await routes.enqueueAutomationRun(...m.trigger);
    tell({ triggered: m.id });
  } catch (err) {
    tell({ triggered: m.id, error: `${err.name} ${err.code ?? ""}`.trim() });
  }
});

// ---- Network ------------------------------------------------------------
const LOCAL = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  let first = args[0];
  if (Array.isArray(first)) first = first[0];
  const isObject = typeof first === "object" && first !== null;
  const path = isObject ? first.path : typeof first === "string" ? first : undefined;
  const host = isObject ? first.host : typeof args[1] === "string" ? args[1] : undefined;
  if (!path && host && !LOCAL.has(host)) {
    tell({ refused: host });
    process.nextTick(() => this.destroy(new Error(`refused connection to ${host}`)));
    return this;
  }
  return connect.apply(this, args);
};

const RESEND = "https://api.resend.com/";
const realFetch = globalThis.fetch;
globalThis.fetch = async function (input, init) {
  const url = String(input);
  if (url.startsWith(RESEND)) {
    // One email, or a campaign's batch.
    const send = url === `${RESEND}emails` || url === `${RESEND}emails/batch`;
    if (send) await hold("before-vendor");
    const response = await realFetch(`http://127.0.0.1:${VENDOR_PORT}/${url.slice(RESEND.length)}`, init);
    if (send) await hold("after-answer");
    return response;
  }
  // billing-service: the spend cap is asked after the first checks, before the claim.
  if (url.endsWith("/internal/spend-cap/check")) await hold("before-claim");
  return realFetch(input, init);
};

// ---- Timers -------------------------------------------------------------
const from = (file) => new Error().stack.includes(file);

const realSetInterval = globalThis.setInterval;
globalThis.setInterval = function (fn, ms, ...args) {
  // The email timer runs every 60 s in production.
  if (ms === 60_000 && from("notification-service/dist/workers/emailSweep.js")) {
    let n = 0;
    return realSetInterval(() => {
      fn(...args);
      tell({ sweep: ++n });
    }, 200);
  }
  return realSetInterval(fn, ms, ...args);
};

const vendorTimeout = Number(process.env.REPEAT_VENDOR_TIMEOUT_MS);
const realSetTimeout = globalThis.setTimeout;
globalThis.setTimeout = function (fn, ms, ...args) {
  // The time limit of a Resend request is 30 s.
  if (vendorTimeout && ms === 30_000 && from("notification-service/dist/lib/resendClient.js")) ms = vendorTimeout;
  return realSetTimeout(fn, ms, ...args);
};

// ---- Mail server --------------------------------------------------------
/** The mail server's socket time limit is 15 s. */
const smtpTimeout = Number(process.env.REPEAT_SMTP_TIMEOUT_MS);
const patchedMail = new WeakSet();
/** An automation email's points: after the take, before and after the send. */
function patchMail(nodemailer) {
  if (patchedMail.has(nodemailer)) return;
  patchedMail.add(nodemailer);
  const create = nodemailer.createTransport;
  nodemailer.createTransport = (options, ...rest) => {
    const transport = create({ ...options, ...(smtpTimeout && { socketTimeout: smtpTimeout }) }, ...rest);
    const verify = transport.verify.bind(transport);
    const sendMail = transport.sendMail.bind(transport);
    // The mail server is asked for a sign of life between the take and the claim.
    transport.verify = async () => {
      await hold("after-take");
      return verify();
    };
    transport.sendMail = async (mail) => {
      await hold("before-vendor");
      const info = await sendMail(mail);
      await hold("after-answer");
      return info;
    };
    return transport;
  };
}

// ---- BullMQ -------------------------------------------------------------
// Campaigns and automations are off in the code. Their own cases, and no others,
// turn them on.
const campaignsOn = process.env.REPEAT_CAMPAIGNS === "1";
const automationsOn = process.env.REPEAT_AUTOMATIONS === "1";
/** A campaign job that failed is tried again after 30 s in production, then 60 s. */
const retryMs = Number(process.env.REPEAT_RETRY_MS ?? 300);
let bullmq;
const load = Module._load;
Module._load = function (request, parent, isMain) {
  const exports = load.call(this, request, parent, isMain);
  if (request === "bullmq") return (bullmq ??= patch(exports));
  if (campaignsOn && request.endsWith("marketingSwitches.js")) exports.EMAIL_CAMPAIGNS_ENABLED = true;
  if (automationsOn && request.endsWith("marketingSwitches.js")) exports.EMAIL_AUTOMATIONS_ENABLED = true;
  if (request === "nodemailer") patchMail(exports);
  return exports;
};

function patch(real) {
  class Worker extends real.Worker {
    constructor(name, processor, options) {
      // A campaign that waits for another run looks again after 30 s.
      const soon = (job, token) => {
        const move = job.moveToDelayed.bind(job);
        job.moveToDelayed = (at, t) => move(Math.min(at, Date.now() + 1_000), t);
        return processor(job, token);
      };
      // The run is saved; BullMQ doesn't know yet that the job is done.
      const saved = async (job, token) => {
        const result = await processor(job, token);
        await hold("after-save");
        return result;
      };
      const wrapped = { "email-campaign-dispatch": soon, "email-automation": saved }[name] ?? processor;
      super(name, wrapped, {
        ...options,
        // A killed process's job is taken again after its lock ends.
        lockDuration: 3_000,
        stalledInterval: 1_000,
        // One at a time, so that "the second request" is the second recipient.
        ...(name === "cold-send" && { concurrency: Number(process.env.REPEAT_COLD_CONCURRENCY ?? 1) }),
        ...(name === "email-automation" && { concurrency: Number(process.env.REPEAT_AUTOMATION_CONCURRENCY ?? 1) }),
      });
    }
  }
  class Queue extends real.Queue {
    constructor(name, options) {
      const defaultJobOptions = name === "email-campaign-dispatch" && {
        ...options.defaultJobOptions,
        backoff: { type: "fixed", delay: retryMs },
      };
      super(name, defaultJobOptions ? { ...options, defaultJobOptions } : options);
    }

    // The tick spreads cold sends over up to a minute.
    add(name, data, options) {
      return super.add(name, data, this.name === "cold-send" && options?.delay ? { ...options, delay: 0 } : options);
    }
  }
  const patched = {};
  for (const key of Object.keys(real)) patched[key] = real[key];
  return Object.assign(patched, { Worker, Queue });
}

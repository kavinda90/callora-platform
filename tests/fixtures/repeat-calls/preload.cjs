// CAL-081: loaded with `node --require` into the built `core` and `io` bundles by
// tests/integration/repeat-calls.check.mjs, and by nothing else. It sends the
// vendor's host to a fake on this machine, refuses every other outside host,
// shortens timers, and holds the process at named points so it can be killed there.
"use strict";

const http = require("node:http");
const https = require("node:https");
const net = require("node:net");
const Module = require("node:module");

const VENDOR_PORT = Number(process.env.REPEAT_VENDOR_PORT);
if (!VENDOR_PORT || !process.send) throw new Error("repeat-calls preload: test use only");

const tell = (message) => process.connected && process.send(message);
process.channel?.unref();

// ---- Hold points: "before-call:3", "after-call:2", "before-vendor:1" ------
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

const httpsRequest = https.request;
https.request = function (options, ...rest) {
  if (typeof options !== "object" || (options.hostname ?? options.host) !== "api.vapi.ai") {
    return httpsRequest.call(this, options, ...rest);
  }
  const { agent, ciphers, ...plain } = options;
  const target = { ...plain, protocol: "http:", host: "127.0.0.1", hostname: "127.0.0.1", port: VENDOR_PORT };
  const wait = options.method?.toUpperCase() === "POST" && options.path === "/call" ? hold("before-vendor") : null;
  if (!wait) return http.request({ ...target, agent: false }, ...rest);
  // No connection until released: the request has not left the process.
  target.createConnection = (_opts, done) => {
    wait.then(() => done(null, net.connect(VENDOR_PORT, "127.0.0.1")));
  };
  return http.request(target, ...rest);
};

const realFetch = globalThis.fetch;
globalThis.fetch = async function (input, init) {
  if (!String(input).endsWith("/internal/call")) return realFetch(input, init);
  await hold("before-call");
  const response = await realFetch(input, init);
  await hold("after-call");
  return response;
};

// ---- Timers -------------------------------------------------------------
const from = (file) => new Error().stack.includes(file);

const realSetInterval = globalThis.setInterval;
globalThis.setInterval = function (fn, ms, ...args) {
  // The sweep runs every 60 s in production.
  if (ms === 60_000 && from("campaign-service/dist/workers/sweep.js")) {
    let n = 0;
    return realSetInterval(() => {
      fn(...args);
      tell({ sweep: ++n });
    }, 300);
  }
  // The timer for lost reports (CAL-210) runs every 5 minutes; only where a case asks.
  if (process.env.REPEAT_LOST_TIMER === "1" && ms === 300_000 && from("calling-service/dist/workers/lostReports.js")) {
    return realSetInterval(fn, 300, ...args);
  }
  return realSetInterval(fn, ms, ...args);
};

const realSetTimeout = globalThis.setTimeout;
globalThis.setTimeout = function (fn, ms, ...args) {
  // The follow-up run polls for a result every 5 s.
  if (ms === 5_000 && from("campaign-service/dist/routes/campaigns.js")) ms = 100;
  return realSetTimeout(fn, ms, ...args);
};

// ---- BullMQ and the call window -----------------------------------------
let bullmq;
const load = Module._load;
Module._load = function (request, parent, isMain) {
  const exports = load.call(this, request, parent, isMain);
  if (request === "bullmq") return (bullmq ??= shortLocks(exports));
  // The rules themselves, in shared; campaign-service only passes them on.
  if (request === "./callWindow.js" && /shared.dist.index\.js$/.test(parent?.filename ?? "") && !exports.__repeatPatched) {
    // Open or shut as the case says, whatever the time of day.
    const open = process.env.REPEAT_WINDOW !== "closed";
    exports.isWithinAllowedWindow = () => open;
    exports.nextAllowedWindow = () => new Date(Date.now() + 3_600_000);
    exports.__repeatPatched = true;
  }
  return exports;
};

function shortLocks(real) {
  // A hand-back of 30 s is cut to 1 s.
  const moveToDelayed = real.Job.prototype.moveToDelayed;
  real.Job.prototype.moveToDelayed = function (timestamp, token) {
    return moveToDelayed.call(this, Math.min(timestamp, Date.now() + 1_000), token);
  };
  class Worker extends real.Worker {
    constructor(name, processor, options) {
      super(name, processor, {
        ...options,
        lockDuration: 2_000,
        stalledInterval: 1_000,
        // As when the process can't renew its lock: blocked, or Redis away.
        ...(process.env.REPEAT_LOSE_LOCKS === "1" && name === "campaign-calls" && { skipLockRenewal: true }),
      });
    }
  }
  const patched = {};
  for (const key of Object.keys(real)) patched[key] = key === "Worker" ? Worker : real[key];
  return patched;
}

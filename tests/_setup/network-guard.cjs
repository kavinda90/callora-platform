/**
 * No test may reach outside this machine (a fake vendor key once got as far as
 * the real vendor). Loading this file patches the process so that every TCP
 * connection and DNS lookup to a non-loopback host fails at once, naming the
 * host. Unix sockets and loopback are allowed.
 *
 * Vitest loads it through `no-outside-network.ts`. Anything else:
 *   node --require <this file> script.js     (or --import)
 *
 * Attempts are also recorded, so that a test fails even if the code under test
 * swallows the error: see `take()`. Child processes and worker threads started
 * from a guarded process are guarded too and record into the same file.
 *
 * Not covered: programs that aren't Node (curl, git), native code that opens its
 * own sockets (the Prisma engine, which only talks to DATABASE_URL), and UDP.
 */
"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const net = require("node:net");
const dns = require("node:dns");
const childProcess = require("node:child_process");
const workerThreads = require("node:worker_threads");
const { syncBuiltinESMExports } = require("node:module");

const STATE = Symbol.for("callora.networkGuard");
const LOG_ENV = "CALLORA_NET_GUARD_LOG";
const PREFIX = "Outside network blocked in tests";

function isLoopback(host) {
  const h = String(host).toLowerCase().replace(/^\[|\]$/g, "").replace(/%.*$/, "").replace(/\.$/, "");
  if (h === "localhost") return true;
  if (net.isIPv4(h)) return h.startsWith("127.") || h === "0.0.0.0";
  if (net.isIPv6(h)) {
    // URL parsing turns ::ffff:127.0.0.1 into ::ffff:7f00:1.
    return h === "::1" || h === "::" || /^::ffff:(127\.|7f[0-9a-f]{2}:)/.test(h);
  }
  return false;
}

function install() {
  if (globalThis[STATE]) return globalThis[STATE];

  let log;
  let taken = 0;
  function newLog() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "callora-net-guard-"));
    log = path.join(dir, `${process.pid}.log`);
    taken = 0;
    process.env[LOG_ENV] = log;
    // Only the process that made the folder removes it.
    process.on("exit", () => fs.rmSync(dir, { recursive: true, force: true }));
  }
  // A process started by a guarded one records into its starter's file.
  if (process.env[LOG_ENV]) log = process.env[LOG_ENV];
  else newLog();

  const state = {
    /** A file of this process's own, also if it was started by a guarded one. */
    own: newLog,
    /** Attempts since the last call, from this process and the ones it started. */
    take() {
      let lines = [];
      try {
        lines = fs.readFileSync(log, "utf8").split("\n").filter(Boolean);
      } catch {
        return [];
      }
      const fresh = lines.slice(taken);
      taken = lines.length;
      return fresh;
    },
  };
  Object.defineProperty(globalThis, STATE, { value: state });

  function blocked(kind, host, port) {
    const what = `${kind} ${host}${port === undefined ? "" : `:${port}`}`;
    const err = new Error(`${PREFIX}: ${what}. Tests may only reach loopback.`);
    err.code = "ERR_OUTSIDE_NETWORK_BLOCKED";
    try {
      fs.appendFileSync(log, `${what}\n`);
    } catch {
      // The connection still fails.
    }
    process.stderr.write(`${err.message}\n`);
    return err;
  }

  // ── TCP: net, tls, http, https and fetch all end up here ──
  const connect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function guardedConnect(...args) {
    // net.connect passes its already normalised arguments as one array.
    const first = Array.isArray(args[0]) ? args[0][0] : args[0];
    let options;
    if (first !== null && typeof first === "object") options = first;
    else if (typeof first === "string" && !/^\d+$/.test(first)) options = { path: first };
    else options = { port: first, host: typeof args[1] === "string" ? args[1] : undefined };

    const host = options.host || "localhost";
    if (options.path || isLoopback(host)) return connect.apply(this, args);

    const err = blocked("connect", host, options.port);
    this.connecting = true;
    process.nextTick(() => this.destroy(err));
    return this;
  };

  // ── DNS ──
  /** `lookup` of an IP literal asks no server, so it isn't a lookup of anything. */
  const allowed = (name, host) => isLoopback(host) || (name === "lookup" && net.isIP(String(host)) !== 0);

  function guardCallback(target, name) {
    const original = target[name];
    if (typeof original !== "function") return;
    const wrapper = function (host, ...rest) {
      const callback = rest[rest.length - 1];
      if (typeof callback !== "function" || !host || allowed(name, host)) {
        return original.call(this, host, ...rest);
      }
      const err = blocked(`dns.${name}`, host);
      process.nextTick(callback, err);
      return {};
    };
    // util.promisify(dns.lookup) uses a symbol property of its own: guard that too.
    for (const symbol of Object.getOwnPropertySymbols(original)) {
      const value = original[symbol];
      wrapper[symbol] =
        typeof value === "function"
          ? function (host, ...rest) {
              if (!host || allowed(name, host)) return value.call(this, host, ...rest);
              return Promise.reject(blocked(`dns.${name}`, host));
            }
          : value;
    }
    target[name] = wrapper;
  }

  function guardPromise(target, name) {
    const original = target[name];
    if (typeof original !== "function") return;
    target[name] = function (host, ...rest) {
      if (!host || allowed(name, host)) return original.call(this, host, ...rest);
      return Promise.reject(blocked(`dns.${name}`, host));
    };
  }

  const names = Object.keys(dns).filter((n) => /^(resolve|reverse$|lookup$|lookupService$)/.test(n));
  for (const name of names) {
    guardCallback(dns, name);
    guardPromise(dns.promises, name);
    guardCallback(dns.Resolver.prototype, name);
    guardPromise(dns.promises.Resolver.prototype, name);
  }

  // ── Child processes and worker threads ──
  const flag = `--require "${__filename}"`;
  function withGuard(env) {
    const options = env.NODE_OPTIONS || "";
    return {
      ...env,
      NODE_OPTIONS: options.includes(__filename) ? options : `${options} ${flag}`.trim(),
      [LOG_ENV]: env[LOG_ENV] || log,
    };
  }

  // spawn, exec, execFile and fork.
  const spawn = childProcess.ChildProcess.prototype.spawn;
  childProcess.ChildProcess.prototype.spawn = function guardedSpawn(options) {
    const env = {};
    for (const pair of options.envPairs || []) {
      const at = pair.indexOf("=", 1);
      env[pair.slice(0, at)] = pair.slice(at + 1);
    }
    const envPairs = Object.entries(withGuard(env)).map(([k, v]) => `${k}=${v}`);
    return spawn.call(this, { ...options, envPairs });
  };

  // The synchronous ones don't go through ChildProcess.
  for (const name of ["spawnSync", "execFileSync", "execSync"]) {
    const original = childProcess[name];
    childProcess[name] = function (...args) {
      let at = args.findIndex((a, i) => i > 0 && a !== null && typeof a === "object" && !Array.isArray(a));
      if (at === -1) {
        at = args.length;
        args.push({});
      }
      args[at] = { ...args[at], env: withGuard(args[at].env || process.env) };
      return original.apply(this, args);
    };
  }

  const Worker = workerThreads.Worker;
  workerThreads.Worker = class extends Worker {
    constructor(file, options = {}) {
      super(file, {
        ...options,
        execArgv: [...(options.execArgv || process.execArgv), "--require", __filename],
      });
    }
  };

  // Children that start with this process's environment.
  process.env.NODE_OPTIONS = withGuard(process.env).NODE_OPTIONS;

  syncBuiltinESMExports();
  return state;
}

module.exports = { ...install(), isLoopback, PREFIX };

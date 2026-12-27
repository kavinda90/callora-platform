/**
 * CAL-067 — keep one failing request (or background promise) from stopping the process.
 *
 * Express 4 ignores the promise an async handler returns. `guardApp` patches the
 * router layer of the Express copy an app is using, so a rejection reaches the
 * normal error path, and mounts a final handler with a fixed body.
 * `installProcessHandlers` covers what has no request.
 *
 * Nothing here logs or returns an error message, URL, header or body.
 *
 * Imports nothing but types, so `services/api-gateway/src/crashGuard.ts` is a
 * byte-for-byte copy of this file (the gateway cannot import @callora/shared).
 */

import type { ErrorRequestHandler, Express } from "express";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Socket } from "node:net";

export type ErrorKind = "request" | "rejection" | "exception" | "job" | "worker" | "startup";

export interface ErrorReport {
  kind: ErrorKind;
  app: string;
  requestId?: string;
  method?: string;
  route?: string;
  status?: number;
  errorName: string;
  errorCode?: string;
  frames: string[];
}

type Reporter = (r: ErrorReport) => void;
type Next = (...args: unknown[]) => void;

// Symbol.for, so two copies of this file in one process share the marks.
const PATCHED = Symbol.for("callora.crashGuard.patched");
const GUARD = Symbol.for("callora.crashGuard.app");
const ROUTE = Symbol.for("callora.crashGuard.route");
const INSTALLED = Symbol.for("callora.crashGuard.process");

interface Guard {
  name: string;
  report: Reporter;
}

type Req = IncomingMessage & {
  baseUrl?: string;
  route?: { path?: unknown };
  app?: { [GUARD]?: Guard };
  requestId?: unknown;
  [ROUTE]?: string;
};

type Handler = ((...args: unknown[]) => unknown) & { [PATCHED]?: boolean };

interface LayerProto {
  handle_request: (this: { handle: Handler }, req: Req, res: ServerResponse, next: Next) => void;
  handle_error: (this: { handle: Handler }, err: unknown, req: Req, res: ServerResponse, next: Next) => void;
  [PATCHED]?: boolean;
}

interface RouterProto {
  process_params: (this: { params: Record<string, Handler[]> }, ...args: unknown[]) => unknown;
}

// ---- Safe description of an error ----------------------------------------

const SAFE_TOKEN = /^[\w.$-]{1,64}$/;
const SAFE_REQUEST_ID = /^[\w-]{1,128}$/;
const SAFE_METHOD = /^[A-Z-]{1,20}$/;
const FRAME = /^\s+at .*?((?:file:\/\/)?\/[^()\s]+:\d+:\d+)\)?$/;
const MAX_STACK_CHARS = 20_000;
const MAX_LINE_CHARS = 500;
const MAX_FRAMES = 10;

/** Property read that survives null, throwing getters and revoked proxies. */
function read(source: unknown, key: string): unknown {
  try {
    return (source as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

function match(value: unknown, pattern: RegExp): string | undefined {
  return typeof value === "string" && pattern.test(value) ? value : undefined;
}

/**
 * `path:line:col` of each stack frame. A message can contain lines that look
 * like frames, so the message is cut off first; if it cannot be found, none.
 */
function stackFrames(err: unknown): string[] {
  const stack = read(err, "stack");
  if (typeof stack !== "string") return [];
  const message = read(err, "message");
  let from: number;
  if (typeof message === "string" && message !== "") {
    const header = `${message}\n`;
    const at = stack.indexOf(header);
    if (at < 0) return [];
    from = at + header.length;
  } else {
    // No message to look for: trust the stack only if its header holds none.
    const end = stack.indexOf("\n");
    if (end < 0 || stack.slice(0, end).includes(":")) return [];
    from = end + 1;
  }
  const frames: string[] = [];
  for (const line of stack.slice(from, from + MAX_STACK_CHARS).split("\n")) {
    if (frames.length >= MAX_FRAMES || !line.startsWith("    at ")) break;
    if (line.length > MAX_LINE_CHARS) continue;
    const location = FRAME.exec(line)?.[1];
    if (location) frames.push(location);
  }
  return frames;
}

export function describeError(err: unknown): Pick<ErrorReport, "errorName" | "errorCode" | "frames"> {
  const out: Pick<ErrorReport, "errorName" | "errorCode" | "frames"> = { errorName: "Error", frames: [] };
  try {
    out.errorName = match(read(err, "name"), SAFE_TOKEN) ?? "Error";
    const code = match(read(err, "code"), SAFE_TOKEN);
    if (code) out.errorCode = code;
    out.frames = stackFrames(err);
  } catch {
    /* describing an error must never raise another */
  }
  return out;
}

function safeReport(report: Reporter, r: ErrorReport): void {
  try {
    report(r);
  } catch {
    /* a broken reporter must not take the request or the process with it */
  }
}

// ---- Request errors -------------------------------------------------------

/**
 * Remember the route pattern while it is still known: Express drops the mount
 * path again before an error handler runs. The mount path is lower-cased
 * because Express ignores case, which would otherwise make new metric labels.
 */
function noteRoute(req: Req): void {
  try {
    if (req[ROUTE] !== undefined) return;
    const base = String(req.baseUrl ?? "").toLowerCase();
    const path = req.route?.path;
    req[ROUTE] = path !== undefined ? base + String(path) : base ? `${base}/*` : "unmatched";
  } catch {
    /* the label stays "unmatched" */
  }
}

function reportRequest(guard: Guard, err: unknown, req: Req, status: number | undefined): void {
  safeReport(guard.report, {
    kind: "request",
    app: guard.name,
    requestId: match(read(req, "requestId"), SAFE_REQUEST_ID),
    method: match(read(req, "method"), SAFE_METHOD),
    route: req[ROUTE] ?? "unmatched",
    status,
    ...describeError(err),
  });
}

/** 4xx only for errors that say they are the client's fault; else 500. */
function statusFor(err: unknown): number {
  const status = read(err, "statusCode") ?? read(err, "status");
  if (typeof status !== "number" || !Number.isInteger(status) || status < 400 || status > 499) return 500;
  if (read(err, "expose") === true) return status;
  // Express's own error for a path parameter that cannot be decoded.
  try {
    return status === 400 && err instanceof URIError ? status : 500;
  } catch {
    return 500;
  }
}

const CONTENT_HEADERS = [
  "Content-Disposition",
  "Content-Encoding",
  "Content-Language",
  "Content-Range",
  "Transfer-Encoding",
  "ETag",
  "Last-Modified",
];

function answer(guard: Guard, err: unknown, req: Req, res: ServerResponse): void {
  try {
    noteRoute(req);
    const status = statusFor(err);
    const started = res.headersSent;
    if (started || status === 500) reportRequest(guard, err, req, started ? res.statusCode : status);
    if (res.writableEnded) return;
    if (started) {
      // Part of an answer is out: close, so it cannot be taken for a whole one.
      res.destroy();
      return;
    }
    for (const header of CONTENT_HEADERS) res.removeHeader(header);
    const body = JSON.stringify({ error: status === 500 ? "Internal server error" : "Bad request" });
    res.statusCode = status;
    res.statusMessage = "";
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.setHeader("Content-Length", Buffer.byteLength(body));
    res.setHeader("Cache-Control", "no-store");
    // Drain an unread body (too large, say) so the client can receive the answer.
    if (!req.complete) {
      req.unpipe();
      req.resume();
    }
    res.end(body);
  } catch {
    try {
      res.destroy();
    } catch {
      /* nothing left to do */
    }
  }
}

// ---- Router patch ---------------------------------------------------------

function isThenable(value: unknown): value is PromiseLike<unknown> {
  if (value === null || (typeof value !== "object" && typeof value !== "function")) return false;
  return typeof (value as { then?: unknown }).then === "function";
}

/**
 * Anything that is not an object could be read by Express as "carry on"
 * (undefined, "route", "router"), which would skip an auth check.
 */
function toError(err: unknown): unknown {
  return err !== null && (typeof err === "object" || typeof err === "function")
    ? err
    : new Error("non-error value thrown");
}

/** Run one handler so that a throw or a rejection goes to `next`, once. */
function run(fallback: Guard, req: Req, res: ServerResponse, next: Next, call: (guarded: Next) => unknown): void {
  const guard = req.app?.[GUARD] ?? fallback;
  let passed = false;
  let failed = false;

  const guarded: Next = (...args) => {
    // The failure already went to next(); a late call must not run another handler.
    if (failed) return;
    const err = args[0];
    if (err && err !== "route" && err !== "router") noteRoute(req);
    passed = true;
    try {
      next(...args);
    } catch (thrown) {
      // Nothing took the request over, so its failure still has to be passed on.
      passed = false;
      throw thrown;
    }
  };

  const fail = (err: unknown): void => {
    if (failed) return;
    failed = true;
    noteRoute(req);
    if (passed) {
      // The next handler owns the answer now.
      reportRequest(guard, err, req, res.headersSent ? res.statusCode : undefined);
      return;
    }
    try {
      next(toError(err));
    } catch (again) {
      answer(guard, again, req, res);
    }
  };

  try {
    const result = call(guarded);
    if (isThenable(result)) result.then(undefined, fail);
  } catch (err) {
    fail(err);
  }
}

function patchRouter(app: Express, guard: Guard): void {
  const router = (app as unknown as { _router?: { stack?: object[] } })._router;
  const layer = router?.stack?.[0]?.constructor.prototype as LayerProto | undefined;
  const routerProto = router ? (Object.getPrototypeOf(router) as RouterProto) : undefined;
  if (
    !layer ||
    !routerProto ||
    typeof layer.handle_request !== "function" ||
    typeof layer.handle_error !== "function" ||
    typeof routerProto.process_params !== "function"
  ) {
    throw new Error("crashGuard: this Express router is not supported");
  }
  if (layer[PATCHED]) return;
  layer[PATCHED] = true;

  layer.handle_request = function handleRequest(req, res, next) {
    const fn = this.handle;
    if (fn.length > 3) return next();
    run(guard, req, res, next, (guarded) => fn(req, res, guarded));
  };

  layer.handle_error = function handleError(error, req, res, next) {
    const fn = this.handle;
    if (fn.length !== 4) return next(error);
    run(guard, req, res, next, (guarded) => fn(error, req, res, guarded));
  };

  // router.param() handlers are not layers.
  const processParams = routerProto.process_params;
  const guardParam = (fn: Handler): Handler => {
    if (fn[PATCHED]) return fn;
    const wrapped: Handler = (...args) => {
      const [req, res, next, ...rest] = args as [Req, ServerResponse, Next, ...unknown[]];
      run(guard, req, res, next, (guarded) => fn(req, res, guarded, ...rest));
    };
    wrapped[PATCHED] = true;
    return wrapped;
  };
  routerProto.process_params = function guardedProcessParams(...args) {
    for (const name of Object.keys(this.params)) {
      if (this.params[name].some((fn) => !fn[PATCHED])) this.params[name] = this.params[name].map(guardParam);
    }
    return processParams.apply(this, args);
  };
}

/**
 * Protect an app. Call it before the routes, and call the result after the last
 * one: that mounts `before` (if given) and the final error handler.
 */
export function guardApp(
  app: Express,
  name: string,
  report: Reporter,
  before?: ErrorRequestHandler
): () => void {
  const guard: Guard = { name, report };
  (app as unknown as { [GUARD]?: Guard })[GUARD] = guard;
  app.use((_req, _res, next) => next()); // creates the router
  patchRouter(app, guard);

  // Process handlers start with listening, so a startup failure still exits.
  const target = app as unknown as { listen: (...args: unknown[]) => NodeJS.EventEmitter };
  const listen = target.listen;
  target.listen = function guardedListen(this: unknown, ...args: unknown[]) {
    const server = listen.apply(this, args);
    server.once("listening", () => installProcessHandlers(name, report));
    return server;
  };

  const finalHandler: ErrorRequestHandler = (err, req, res, _next) => {
    answer(guard, err, req as unknown as Req, res);
  };
  return () => {
    if (before) app.use(before);
    app.use(finalHandler);
  };
}

// ---- Process and proxy ----------------------------------------------------

/** Once per process. Both events are logged and counted; the process keeps running. */
export function installProcessHandlers(name: string, report: Reporter): void {
  const target = process as unknown as { [INSTALLED]?: boolean };
  if (target[INSTALLED]) return;
  target[INSTALLED] = true;
  process.on("unhandledRejection", (reason) => {
    safeReport(report, { kind: "rejection", app: name, ...describeError(reason) });
  });
  process.on("uncaughtException", (err) => {
    safeReport(report, { kind: "exception", app: name, ...describeError(err) });
  });
}

/** Proxy `proxyRes` listener: an upstream that dies mid-answer must not leave the client waiting. */
export function closeWithUpstream(proxyRes: IncomingMessage, _req: unknown, res: ServerResponse): void {
  proxyRes.once("close", () => {
    if (!proxyRes.complete) res.destroy();
  });
}

/**
 * Proxy `error` listener. The library's own answer names our internal address and
 * repeats the path, which can hold a token (CAL-215).
 */
export function plainProxyError(err: unknown, _req: unknown, res: ServerResponse | Socket): void {
  // The code only: the message holds our address.
  const { code } = (err ?? {}) as { code?: unknown };
  console.error(`[proxy] upstream failed: ${typeof code === "string" ? code : "unknown"}`);
  if (!("writeHead" in res)) return void res.destroy();
  if (res.headersSent) return void res.destroy();
  res.writeHead(504, { "content-type": "application/json" });
  res.end(JSON.stringify({ error: "Service unavailable" }));
}

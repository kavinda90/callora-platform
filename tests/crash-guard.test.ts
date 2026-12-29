/**
 * CAL-067 — guard: every service and bundle has the request and process protection.
 *
 * Entry points are found on disk, so a new service is covered without editing this
 * file. Part 1 reads the sources; part 2 imports every entry point, with Redis,
 * BullMQ and Prisma faked, and sends failing requests into the app it builds.
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import express, { type Express } from "express";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import ts from "typescript";
import { ROOT, entryPoints, packagesIn, request, serve, sourceFiles } from "./_helpers/crash-guard";
import { registry } from "@callora/shared";

const logLines = vi.hoisted(() => {
  Object.assign(process.env, {
    NODE_ENV: "test",
    NEXTAUTH_SECRET: "test-nextauth-secret-0123456789abcdef",
    PLATFORM_JWT_SECRET: "test-platform-secret-0123456789abcdef",
    DNC_HASH_PEPPER: "test-pepper",
    VAPI_WEBHOOK_SECRET: "test-vapi-secret",
    REDIS_URL: "redis://127.0.0.1:1",
  });
  delete process.env.SENTRY_DSN;
  return [] as string[];
});

// The real pino, writing into an array instead of stdout.
vi.mock("../shared/src/observability/logger", async () => {
  const { default: pino } = await import("pino");
  const logger = pino({ base: undefined }, { write: (line: string) => void logLines.push(line) });
  return { logger, withRequestId: () => logger };
});
vi.mock("bullmq", async () => {
  const { EventEmitter } = await import("node:events");
  class Queue extends EventEmitter {
    add = async () => ({ id: "job" });
    getRepeatableJobs = async () => [];
    removeRepeatableByKey = async () => true;
    close = async () => undefined;
  }
  class Worker extends EventEmitter {
    constructor(readonly name: string) {
      super();
    }
    close = async () => undefined;
  }
  return { Queue, Worker, QueueEvents: Queue, Job: class {}, DelayedError: Error, UnrecoverableError: Error };
});
vi.mock("ioredis", async () => {
  const { EventEmitter } = await import("node:events");
  class Redis extends EventEmitter {
    ping = async () => "PONG";
    quit = async () => "OK";
    duplicate = () => new Redis();
  }
  return { Redis, default: Redis };
});

// =====================================================================
// Part 1 — the sources
// =====================================================================

const APP_METHODS = new Set(["use", "get", "post", "put", "patch", "delete", "all", "options", "head", "param"]);
/** Calls that await, or hand to Express, the promise of an async callback. */
const AWAITS_CALLBACK = new Set([
  "runCommand", // platform-service/src/seed/run.ts: awaits it in a try
  "releaseDomain",
  "planRoute", // billing routes: awaits inside its try
  ...APP_METHODS,
  "map",
  "then",
  "$transaction",
  // calling-service/src/services/numberProvisioner.ts, inside a transaction (CAL-228).
  "oneAtATime",
  // campaign-service/src/workers/trialExpiryWorker.ts: a transaction, awaited in a try (CAL-076).
  "unlessChanged",
  // campaign-service/src/services/team.ts: a transaction, returned to the route (CAL-259).
  "changeMember",
  // auth-service/src/lib/invitations.ts: the same (CAL-259).
  "asAdmin",
  // notification-service/src/lib/emailClaim.ts, inside a transaction (CAL-169).
  "claimEmails",
  "settleEmail",
  "$use",
  "Worker",
  "timeVendorCall",
  "withSpan",
  "startActiveSpan",
]);

interface Source {
  path: string;
  text: string;
}

function parse({ path, text }: Source): ts.SourceFile {
  return ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
}

function walk(node: ts.Node, visit: (n: ts.Node) => void): void {
  visit(node);
  ts.forEachChild(node, (child) => walk(child, visit));
}

function calleeName(node: ts.CallExpression | ts.NewExpression): string {
  const callee = node.expression;
  if (ts.isPropertyAccessExpression(callee)) return callee.name.text;
  return ts.isIdentifier(callee) ? callee.text : "";
}

function isAsync(node: ts.Node): boolean {
  return (
    (ts.isArrowFunction(node) || ts.isFunctionExpression(node) || ts.isFunctionDeclaration(node)) &&
    !!node.modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword)
  );
}

/** Variables assigned from a call to guardApp or wireObservabilityFront: the "finish" functions. */
function guardCalls(tree: ts.SourceFile): { finish: string; app: string; end: number; scope: ts.Node }[] {
  const found: { finish: string; app: string; end: number; scope: ts.Node }[] = [];
  walk(tree, (node) => {
    if (!ts.isCallExpression(node) || !["guardApp", "wireObservabilityFront"].includes(calleeName(node))) return;
    // The wrapper inside shared is not an app; only a variable assignment counts.
    if (!ts.isVariableDeclaration(node.parent)) return;
    let scope: ts.Node = node;
    while (scope.parent && !ts.isFunctionLike(scope)) scope = scope.parent;
    found.push({
      finish: node.parent.name.getText(),
      app: node.arguments[0]?.getText() ?? "",
      end: node.end,
      scope,
    });
  });
  return found;
}

/** Rule: the protection is finished after the last route. */
function checkFinished(source: Source): string[] {
  const tree = parse(source);
  const problems: string[] = [];
  walk(tree, (node) => {
    if (ts.isCallExpression(node) && ["guardApp", "wireObservabilityFront"].includes(calleeName(node))) {
      if (!ts.isVariableDeclaration(node.parent)) problems.push("guard result is thrown away");
    }
  });
  for (const { finish, app, scope } of guardCalls(tree)) {
    let finishedAt = -1;
    let lastRoute = -1;
    walk(scope, (node) => {
      if (!ts.isCallExpression(node)) return;
      if (ts.isIdentifier(node.expression) && node.expression.text === finish) finishedAt = node.pos;
      const callee = node.expression;
      const onApp =
        ts.isPropertyAccessExpression(callee) && callee.expression.getText() === app && APP_METHODS.has(callee.name.text);
      // mountXRoutes(app) adds routes too.
      const mounts = /^mount[A-Z]/.test(calleeName(node)) && node.arguments[0]?.getText() === app;
      if (onApp || mounts) lastRoute = Math.max(lastRoute, node.pos);
    });
    if (finishedAt < 0) problems.push(`${finish}() is never called`);
    else if (lastRoute > finishedAt) problems.push(`a route is added after ${finish}()`);
  }
  return problems;
}

/** Rule: an entry point listens on a guarded app, or installs the process handlers itself. */
function checkEntry(source: Source, appSource?: Source): string[] {
  const tree = parse(source);
  const listens: string[] = [];
  let installs = false;
  let fromCreateApp = false;
  walk(tree, (node) => {
    if (!ts.isCallExpression(node)) return;
    if (calleeName(node) === "installProcessHandlers") installs = true;
    if (calleeName(node) === "listen") listens.push(node.expression.getText());
    if (calleeName(node) === "createApp" && ts.isVariableDeclaration(node.parent)) {
      fromCreateApp = node.parent.name.getText() === "app";
    }
  });
  if (listens.some((l) => l !== "app.listen")) return ["listens other than through app.listen("];
  if (listens.length === 0) return installs ? [] : ["neither listens nor installs the process handlers"];
  const guardedHere = guardCalls(tree).some((g) => g.app === "app");
  const guardedInApp = fromCreateApp && !!appSource && guardCalls(parse(appSource)).some((g) => g.app === "app");
  return guardedHere || guardedInApp ? [] : ["listens on an app that is not guarded"];
}

/** Rule: every BullMQ worker is watched. */
function checkWorkers(source: Source): string[] {
  let workers = 0;
  let watched = 0;
  walk(parse(source), (node) => {
    if (ts.isNewExpression(node) && calleeName(node) === "Worker") workers++;
    if (ts.isCallExpression(node) && calleeName(node) === "watchWorker") watched++;
  });
  return workers > watched ? [`${workers} new Worker( but ${watched} watchWorker(`] : [];
}

/** Rule: every proxy closes the client connection when its upstream dies, and answers an outage itself (CAL-215). */
function checkProxies(source: Source): string[] {
  const tree = parse(source);
  const declarations = new Map<string, string>();
  walk(tree, (node) => {
    if (ts.isVariableDeclaration(node) && node.initializer) declarations.set(node.name.getText(), node.initializer.getText());
  });
  const problems: string[] = [];
  walk(tree, (node) => {
    if (!ts.isCallExpression(node) || calleeName(node) !== "createProxyMiddleware") return;
    const arg = node.arguments[0];
    const options = arg && ts.isIdentifier(arg) ? (declarations.get(arg.text) ?? "") : (arg?.getText() ?? "");
    if (!/proxyRes\s*:\s*closeWithUpstream\b/.test(options)) problems.push("createProxyMiddleware( without closeWithUpstream");
    if (!/\berror\s*:/.test(options)) problems.push("createProxyMiddleware( without an error listener");
  });
  return problems;
}

/**
 * Rule: no async callback given to something that drops its promise. No patch can
 * catch those. Inline functions and functions declared in the same file are seen;
 * an async function imported from elsewhere and passed by name is not.
 */
function checkAsyncCallbacks(source: Source): string[] {
  const tree = parse(source);
  const asyncNames = new Set<string>();
  walk(tree, (node) => {
    if (ts.isFunctionDeclaration(node) && node.name && isAsync(node)) asyncNames.add(node.name.text);
    if (ts.isVariableDeclaration(node) && node.initializer && isAsync(node.initializer)) asyncNames.add(node.name.getText());
  });
  const problems: string[] = [];
  walk(tree, (node) => {
    if (!ts.isCallExpression(node) && !ts.isNewExpression(node)) return;
    const name = calleeName(node);
    if (AWAITS_CALLBACK.has(name)) return;
    for (const arg of node.arguments ?? []) {
      if (isAsync(arg) || (ts.isIdentifier(arg) && asyncNames.has(arg.text))) {
        problems.push(`async callback passed to ${name}()`);
      }
    }
  });
  return problems;
}

/** Rule: a ':' in a mount path would put ids into the route label. */
function checkMountPaths(source: Source): string[] {
  const problems: string[] = [];
  walk(parse(source), (node) => {
    if (!ts.isCallExpression(node) || calleeName(node) !== "use") return;
    const first = node.arguments[0];
    if (first && ts.isStringLiteralLike(first) && first.text.includes(":")) problems.push(`mount path ${first.text}`);
  });
  return problems;
}

/** Rule: every service and bundle folder has an entry point. */
function packagesWithoutEntry(packages: string[], entries: string[]): string[] {
  return packages.filter((pkg) => !entries.some((e) => e.startsWith(`${pkg}/`)));
}

/** Rule: one Express only, because the guard patches the copy the app uses. */
function extraExpressCopies(lockPackages: string[]): string[] {
  return lockPackages.filter((k) => /(^|\/)node_modules\/express$/.test(k) && k !== "node_modules/express");
}

function load(path: string): Source {
  return { path, text: readFileSync(path, "utf8") };
}

function violations(check: (s: Source) => string[], files: string[]): string[] {
  return files.flatMap((f) => check(load(f)).map((p) => `${relative(ROOT, f)}: ${p}`));
}

describe("guard: sources", () => {
  const files = sourceFiles().filter((f) => !f.endsWith(join("api-gateway", "src", "crashGuard.ts")));
  const entries = entryPoints();

  it("every service and bundle has an entry point", () => {
    const packages = ["services", "bundles"].flatMap((g) => packagesIn(g).map((p) => join(ROOT, g, p)));
    expect(packagesWithoutEntry(packages, entries)).toEqual([]);
    expect(entries.length).toBeGreaterThanOrEqual(14);
  });

  it("every entry point is protected", () => {
    const appOf = (entry: string) => {
      const app = join(dirname(entry), "app.ts");
      return basename(entry) === "index.ts" && files.includes(app) ? load(app) : undefined;
    };
    expect(violations((s) => checkEntry(s, appOf(s.path)), entries)).toEqual([]);
  });

  it("every guard is finished after its last route", () => {
    expect(violations(checkFinished, files)).toEqual([]);
    expect(files.filter((f) => guardCalls(parse(load(f))).length > 0).length).toBeGreaterThanOrEqual(13);
  });

  it("every worker is watched and every proxy closes with its upstream", () => {
    expect(violations(checkWorkers, files)).toEqual([]);
    expect(violations(checkProxies, files)).toEqual([]);
  });

  // CAL-081: a handler of its own could exit before the shared shutdown has let
  // the workers finish.
  it("no service or bundle handles SIGTERM or SIGINT itself", () => {
    const own = /process\s*\.\s*(on|once|addListener|prependListener)\(\s*["'`]SIG(TERM|INT)/;
    expect(files.filter((f) => own.test(load(f).text)).map((f) => relative(ROOT, f))).toEqual([]);
    expect(own.test(`process.once("SIGTERM", stop);`)).toBe(true);
  });

  it("no async callback drops its promise", () => {
    expect(violations(checkAsyncCallbacks, files)).toEqual([]);
  });

  it("no mount path has a parameter, there is one Express, and the gateway's copy is identical", () => {
    expect(violations(checkMountPaths, files)).toEqual([]);
    const lock = JSON.parse(readFileSync(join(ROOT, "package-lock.json"), "utf8")) as { packages: Record<string, unknown> };
    expect(Object.keys(lock.packages)).toContain("node_modules/express");
    expect(extraExpressCopies(Object.keys(lock.packages))).toEqual([]);
    const shared = readFileSync(join(ROOT, "shared/src/observability/crashGuard.ts"));
    expect(readFileSync(join(ROOT, "services/api-gateway/src/crashGuard.ts")).equals(shared)).toBe(true);
  });
});

describe("guard: each source rule rejects a bad sample", () => {
  const sample = (text: string): Source => ({ path: "/sample.ts", text });
  const guardedApp = sample(`
    export function createApp() { const app = express(); const done = wireObservabilityFront(app, "x"); done(); return app; }`);
  const entry = `const app = createApp(); app.listen(1);`;

  it.each<[string, string, Source | undefined]>([
    ["an app without the guard", entry, sample(`export function createApp() { return express(); }`)],
    ["its own bare app", `const app = express(); app.listen(1);`, undefined],
    ["listen on an http server", `const app = createApp(); http.createServer(app).listen(1);`, guardedApp],
    ["a worker process without handlers", `startWorker();`, undefined],
  ])("entry: %s", (_label, text, appSource) => {
    expect(checkEntry(sample(text), appSource)).not.toEqual([]);
  });

  it("entry: accepts the guarded shapes", () => {
    expect(checkEntry(sample(entry), guardedApp)).toEqual([]);
    expect(checkEntry(sample(`startWorker(); installProcessHandlers("w");`))).toEqual([]);
  });

  it.each([
    ["never finished", `const app = express(); const done = guardApp(app, "x"); app.get("/", h);`],
    ["result dropped", `const app = express(); guardApp(app, "x");`],
    ["a route after it", `const app = express(); const done = guardApp(app, "x"); done(); app.use("/late", r);`],
    ["a mount helper after it", `const app = express(); const done = guardApp(app, "x"); done(); mountRoutes(app);`],
  ])("finish: %s", (_label, text) => {
    expect(checkFinished(sample(text))).not.toEqual([]);
  });

  it("workers: one unwatched", () => {
    expect(checkWorkers(sample(`const a = new Worker("a", f); const b = new Worker("b", f); watchWorker(a, "x");`))).not.toEqual([]);
  });

  it.each([
    ["inline options", `createProxyMiddleware({ target });`],
    ["options in a variable", `const o = { target }; createProxyMiddleware(o);`],
    ["no answer of its own", `createProxyMiddleware({ on: { proxyRes: closeWithUpstream } });`],
    ["only imported", `import { closeWithUpstream } from "x"; createProxyMiddleware({ target });`],
  ])("proxy: %s", (_label, text) => {
    expect(checkProxies(sample(text))).not.toEqual([]);
  });

  it.each([
    ["an upload callback", `upload.single("f")(req, res, async (err) => { await x(); });`],
    ["an event listener", `worker.on("failed", async () => {});`],
    ["a timer", `setInterval(async () => {}, 1);`],
    ["a named async function", `async function tick() {} setTimeout(tick, 1);`],
    ["a new Promise executor", `new Promise(async (r) => r(await x()));`],
  ])("async callback: %s", (_label, text) => {
    expect(checkAsyncCallbacks(sample(text))).not.toEqual([]);
  });

  it("entry point: a package without one", () => {
    expect(packagesWithoutEntry(["/s/a", "/s/a-new"], ["/s/a/src/index.ts"])).toEqual(["/s/a-new"]);
  });

  it("express: a nested second copy", () => {
    const keys = ["node_modules/express", "services/x/node_modules/express", "node_modules/express-rate-limit"];
    expect(extraExpressCopies(keys)).toEqual(["services/x/node_modules/express"]);
  });

  it("mount path: a parameter", () => {
    expect(checkMountPaths(sample(`app.use("/orgs/:id", router);`))).not.toEqual([]);
  });
});

// =====================================================================
// Part 2 — behaviour, in every app an entry point builds
// =====================================================================

vi.setConfig({ testTimeout: 30_000 });

const MARKER = "MARKER-7f3a9c";
const PROCESS_EVENTS = ["unhandledRejection", "uncaughtException"] as const;
const INSTALLED = Symbol.for("callora.crashGuard.process");
const LOG_FIELDS = new Set([
  "kind", "app", "requestId", "method", "route", "status", "errorName", "errorCode", "frames",
  "level", "time", "msg", // added by pino
]);

class MarkerLeakError extends Error {
  name = "MarkerLeakError";
}

type AppInternals = Express & { _router: { stack: { handle: (...args: unknown[]) => unknown }[] } };

interface Built {
  name: string;
  app: Express;
  server: EventEmitter;
  /** Service apps mounted inside this one. */
  children: Express[];
}

/** Put a router after the app's own routes, just before its error handlers. */
function insert(app: Express, path: string, router: express.Router): void {
  app.use(path, router);
  const stack = (app as AppInternals)._router.stack;
  const layer = stack.pop()!;
  let at = stack.length;
  while (at > 0 && stack[at - 1].handle.length === 4) at--;
  stack.splice(at, 0, layer);
}

const ran: string[] = [];
const mark = (label: string) => (_req: express.Request, res: express.Response) => {
  ran.push(label);
  res.end(label);
};

const boom = () => new MarkerLeakError(`${MARKER} password=hunter2`);
const VALUES: Record<string, unknown> = { undefined: undefined, null: null, empty: "", zero: 0, route: "route", router: "router", string: MARKER };

function failingRouter(): express.Router {
  const r = express.Router();
  r.get("/ok", mark("ok"));
  r.get("/item/:id", async () => {
    throw boom();
  });
  r.get("/sync", () => {
    throw boom();
  });
  r.get("/mw", async () => {
    throw boom();
  }, mark("PROTECTED"));
  const sub = express();
  sub.get("/x", async () => {
    throw boom();
  });
  r.use("/sub", sub);
  r.get("/value/:which", (req) => Promise.reject(VALUES[req.params.which]), mark("PROTECTED"));
  r.get("/value/:which", mark("PROTECTED"));
  r.param("pid", async () => {
    throw boom();
  });
  r.get("/param/:pid", mark("PROTECTED"));
  r.get("/next-then-reject", async (_req, _res, next) => {
    next();
    throw boom();
  }, mark("next-handler"));
  r.get("/answer-then-reject", async (_req, res) => {
    res.json({ done: true });
    throw boom();
  });
  r.get("/partial", async (_req, res) => {
    res.write("part");
    throw boom();
  });
  r.get("/twice", (_req, _res, next) => {
    next();
    next();
  }, mark("twice"));
  return r;
}

async function errorCount(): Promise<number> {
  const metric = await registry.getSingleMetric("callora_errors_total")?.get();
  return metric ? metric.values.reduce((sum, v) => sum + v.value, 0) : 0;
}

const entryNames = entryPoints().map((f) => relative(ROOT, f));
const workerOnly = entryNames.filter((e) => e.endsWith("worker.ts"));
const serving = entryNames.filter((e) => !workerOnly.includes(e));

/** Import an entry point with listen() stubbed, and hand back what it built. */
async function start(entry: string): Promise<Built> {
  const proto = express.application as unknown as { listen: unknown; use: (...args: unknown[]) => unknown };
  const { listen, use } = proto;
  let captured: { app: Express; server: EventEmitter } | undefined;
  const children: Express[] = [];
  proto.listen = function (this: Express) {
    const server = Object.assign(new EventEmitter(), { close: () => undefined });
    captured = { app: this, server };
    return server;
  };
  proto.use = function (this: unknown, ...args: unknown[]) {
    for (const a of args.flat()) {
      if (typeof a === "function" && "handle" in a && "set" in a) children.push(a as unknown as Express);
    }
    return use.apply(this, args);
  };
  try {
    await import(/* @vite-ignore */ join(ROOT, entry));
  } finally {
    proto.listen = listen;
    proto.use = use;
  }
  expect(captured, `${entry} did not call app.listen`).toBeDefined();
  const [group, pkg] = entry.split("/");
  return { name: group === "bundles" ? `callora-${pkg}` : pkg, ...captured!, children };
}

/** Listeners that emitting `event` adds, removed again so entry points do not add up. */
function processListenersAddedBy(action: () => void): number[] {
  const before = PROCESS_EVENTS.map((e) => process.listeners(e as "uncaughtException"));
  delete (process as unknown as Record<symbol, unknown>)[INSTALLED];
  action();
  return PROCESS_EVENTS.map((event, i) => {
    const added = process.listeners(event as "uncaughtException").filter((l) => !before[i].includes(l));
    for (const l of added) process.off(event as "uncaughtException", l);
    return added.length;
  });
}

describe.each(serving)("guard: %s", (entry) => {
  let built: Built;
  let server: Awaited<ReturnType<typeof serve>>;
  const consoleLines: string[] = [];
  const spies: { mockRestore(): void }[] = [];
  let forwarded = 0;

  beforeAll(async () => {
    built = await start(entry);
    insert(built.app, "/__qa__", failingRouter());
    server = await serve(built.app as never);
  }, 30_000);

  afterAll(async () => {
    await server?.close();
  });

  beforeEach(() => {
    logLines.length = 0;
    consoleLines.length = 0;
    ran.length = 0;
    for (const s of spies.splice(0)) s.mockRestore();
    for (const method of ["log", "info", "warn", "error", "debug"] as const) {
      spies.push(vi.spyOn(console, method).mockImplementation((...args) => void consoleLines.push(args.join(" "))));
    }
    return () => spies.splice(0).forEach((s) => s.mockRestore());
  });

  // A different client address each time, so no rate limit is reached.
  const call = (path: string) =>
    request(server.port, path, { headers: { "x-forwarded-for": `203.0.113.${++forwarded % 250}` } });

  /** The gateway has no shared logger: it writes its report with console.error. */
  const reports = (): Record<string, unknown>[] =>
    (built.name === "api-gateway" ? consoleLines.filter((l) => l.startsWith("{")) : logLines).map((l) => JSON.parse(l));

  const settle = () => new Promise((r) => setTimeout(r, 20));

  async function expectFailure(path: string, route: string, app = built.name): Promise<void> {
    const before = await errorCount();
    logLines.length = 0;
    consoleLines.length = 0;

    const res = await call(path);

    expect(res.status).toBe(500);
    expect(res.body).toBe('{"error":"Internal server error"}');
    expect(res.headers["content-type"]).toBe("application/json; charset=utf-8");
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(JSON.stringify(res.headers)).not.toContain(MARKER);
    expect(ran).toEqual([]);

    const lines = reports();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ kind: "request", app, method: "GET", route, status: 500 });
    expect(Object.keys(lines[0]).filter((k) => !LOG_FIELDS.has(k))).toEqual([]);
    expect(logLines.join("") + consoleLines.join("\n")).not.toContain(MARKER);
    expect(await errorCount()).toBe(before + (built.name === "api-gateway" ? 0 : 1));

    expect((await call("/__qa__/ok")).body).toBe("ok");
    ran.length = 0;
  }

  it("answers a rejecting handler with the fixed body, and logs and counts it once by route pattern", async () => {
    await expectFailure("/__QA__/item/record-4711", "/__qa__/item/:id");
  });

  it.each([
    ["a synchronous throw", "/__qa__/sync", "/__qa__/sync"],
    ["a rejecting middleware", "/__qa__/mw", "/__qa__/mw"],
    ["a mounted sub-app", "/__qa__/sub/x", "/__qa__/sub/x"],
    ["a param handler", "/__qa__/param/1", "/__qa__/param/:pid"],
  ])("does the same for %s", async (_label, path, route) => {
    await expectFailure(path, route);
  });

  it.each(Object.keys(VALUES))("never falls through when a handler rejects with %s", async (which) => {
    await expectFailure(`/__qa__/value/${which}`, "/__qa__/value/:which");
  });

  it("leaves the answer to the next handler after next() then a rejection", async () => {
    const res = await call("/__qa__/next-then-reject");
    await settle();
    expect(res).toMatchObject({ status: 200, body: "next-handler" });
    expect(ran).toEqual(["next-handler"]);
    expect(reports()).toHaveLength(1);
  });

  it("keeps a whole answer that was followed by a rejection", async () => {
    const res = await call("/__qa__/answer-then-reject");
    await settle();
    expect(res).toMatchObject({ status: 200, body: '{"done":true}', complete: true });
    expect(reports()).toHaveLength(1);
  });

  it("closes a partial answer without appending to it", async () => {
    const res = await call("/__qa__/partial");
    expect(res).toMatchObject({ status: 200, body: "part", complete: false });
    expect(reports()).toHaveLength(1);
    expect((await call("/__qa__/ok")).status).toBe(200);
  });

  it("leaves a double next() as it is", async () => {
    const res = await call("/__qa__/twice");
    expect(res).toMatchObject({ status: 200, body: "twice" });
    expect(reports()).toHaveLength(0);
  });

  it("protects every service app mounted inside it", async () => {
    const mounted: Record<string, number> = { "callora-core": 4, "callora-edge": 2, "callora-io": 1 };
    expect(built.children.length).toBeGreaterThanOrEqual(mounted[built.name] ?? 0);
    for (const [i, child] of built.children.entries()) {
      insert(child, `/__child${i}__`, failingRouter());
      const before = await errorCount();
      logLines.length = 0;
      const res = await call(`/__child${i}__/item/1`);
      expect(res.status, `child ${i}`).toBe(500);
      expect(res.body).toBe('{"error":"Internal server error"}');
      expect(logLines).toHaveLength(1);
      expect(logLines[0]).not.toContain(MARKER);
      expect(await errorCount()).toBe(before + 1);
    }
  });

  it("hands errors to Sentry just before the final handler", () => {
    const tail = (built.app as AppInternals)._router.stack.slice(-2).map((layer) => layer.handle);
    expect(tail[0].name).toBe("sentryErrorHandler");
    expect(tail[1].length).toBe(4);
  });

  it("adds one listener for each process event once it is listening, and none before", () => {
    const counts = () => PROCESS_EVENTS.map((e) => process.listenerCount(e));
    const before = counts();
    expect(processListenersAddedBy(() => built.server.emit("listening"))).toEqual([1, 1]);
    expect(counts()).toEqual(before);
  });
});

describe.each(workerOnly)("guard: %s", (entry) => {
  it("installs the process handlers", async () => {
    const on = vi.spyOn(process, "on");
    delete (process as unknown as Record<symbol, unknown>)[INSTALLED];
    const added = async () => {
      const before = PROCESS_EVENTS.map((e) => process.listeners(e as "uncaughtException"));
      await import(/* @vite-ignore */ join(ROOT, entry));
      return PROCESS_EVENTS.map((event, i) => {
        const fresh = process.listeners(event as "uncaughtException").filter((l) => !before[i].includes(l));
        for (const l of fresh) process.off(event as "uncaughtException", l);
        return fresh.length;
      });
    };
    expect(await added()).toEqual([1, 1]);
    on.mockRestore();
  });
});

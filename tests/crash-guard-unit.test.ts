/**
 * CAL-067 — the crash guard itself, on a small app wired as every service is.
 *
 * The central risk: an auth check that fails must never let the request through.
 * In plain Express, next(undefined), next("route") and next("router") all mean
 * "carry on", so a handler that fails with one of those must still end at 500.
 */
import { describe, it, expect, vi, beforeAll, beforeEach } from "vitest";
import express, { type Express, type RequestHandler } from "express";
import cors from "cors";
import { readdirSync, existsSync } from "node:fs";
import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";
import { ROOT, request, serve } from "./_helpers/crash-guard";
import { describeError, registry, wireObservabilityFront } from "@callora/shared";
import { guardApp, installProcessHandlers } from "../shared/src/observability/crashGuard";

const { logLines, session } = vi.hoisted(() => {
  process.env.NODE_ENV = "test";
  delete process.env.SENTRY_DSN;
  return { logLines: [] as string[], session: vi.fn() };
});

vi.mock("../shared/src/observability/logger", async () => {
  const { default: pino } = await import("pino");
  const logger = pino({ base: undefined }, { write: (line: string) => void logLines.push(line) });
  return { logger, withRequestId: () => logger };
});
// Only for the services' requireAuth files below.
vi.mock("../shared/src/auth/index", () => ({ checkTenantSession: session }));

const MARKER = "MARKER-51ce0b";
const FAILED = '{"error":"Internal server error"}';
const BAD = '{"error":"Bad request"}';

const ran: string[] = [];
const protectedHandler =
  (label: string): RequestHandler =>
  (_req, res) => {
    ran.push(label);
    res.json({ secret: "tenant data" });
  };

async function errorCount(): Promise<number> {
  const metric = await registry.getSingleMetric("callora_errors_total")!.get();
  return metric.values.reduce((sum, v) => sum + v.value, 0);
}

/** Wire an app the way every createApp does and serve it for one test. */
async function ask(
  build: (app: Express) => void,
  path: string,
  opts: Parameters<typeof request>[2] = {}
) {
  const app = express();
  const finish = wireObservabilityFront(app, "unit");
  build(app);
  finish();
  const server = await serve(app);
  try {
    const res = await request(server.port, path, opts);
    await new Promise((r) => setTimeout(r, 25)); // late next() calls and late reports
    return res;
  } finally {
    await server.close();
  }
}

beforeEach(() => {
  ran.length = 0;
  logLines.length = 0;
});

// ---------------------------------------------------------------------------
describe("a failing auth check never lets the request through", () => {
  const values: [string, unknown][] = [
    ["undefined", undefined],
    ["null", null],
    ['""', ""],
    ["0", 0],
    ["false", false],
    ['"route"', "route"],
    ['"router"', "router"],
  ];

  const modes: [string, (value: unknown) => RequestHandler][] = [
    ["rejects", (value) => () => Promise.reject(value)],
    [
      "throws",
      (value) => () => {
        throw value;
      },
    ],
  ];

  /**
   * Each layout puts the check in front of a protected handler and adds every
   * later handler that "carry on" could reach: next in the chain, next route,
   * next router, next app.
   */
  const layouts: Record<string, (app: Express, check: RequestHandler) => void> = {
    "a route middleware": (app, check) => {
      const r = express.Router();
      r.get("/x", check, protectedHandler("chain"));
      r.get("/x", protectedHandler("next route"));
      app.use("/g", r);
      app.get("/g/x", protectedHandler("after the router"));
    },
    "a router-level middleware": (app, check) => {
      const r = express.Router();
      r.use(check);
      r.get("/x", protectedHandler("route"));
      app.use("/g", r);
      app.get("/g/x", protectedHandler("after the router"));
    },
    "a param handler": (app, check) => {
      const r = express.Router();
      r.param("id", check);
      r.get("/:id", protectedHandler("route"));
      r.get("/x", protectedHandler("next route"));
      app.use("/g", r);
      app.get("/g/x", protectedHandler("after the router"));
    },
    "a mounted sub-app": (app, check) => {
      const sub = express();
      sub.use(check);
      sub.get("/x", protectedHandler("sub route"));
      app.use("/g", sub);
      app.get("/g/x", protectedHandler("after the sub-app"));
    },
  };

  describe.each(Object.entries(layouts))("in %s", (_layout, build) => {
    describe.each(modes)("that %s", (_mode, fail) => {
      it.each(values)("with %s", async (_label, value) => {
        const res = await ask((app) => build(app, fail(value)), "/g/x");

        expect(ran).toEqual([]);
        expect(res.status).toBe(500);
        expect(res.body).toBe(FAILED);
        expect(logLines).toHaveLength(1);
      });
    });
  });

  it("holds for an error handler that fails with one of them", async () => {
    const res = await ask((app) => {
      app.get("/x", () => {
        throw new Error("first");
      });
      app.use(((_err, _req, _res, _next) => Promise.reject("router")) as express.ErrorRequestHandler);
      app.get("/x", protectedHandler("after"));
    }, "/x");
    expect(ran).toEqual([]);
    expect(res).toMatchObject({ status: 500, body: FAILED });
  });

  // Each layout answers the error before the end of the stack, so a late next()
  // would have somewhere to go: the protected handler registered after that point.
  const late: Record<string, (app: Express, check: RequestHandler) => void> = {
    "a route chain": (app, check) => {
      app.get("/x", check, protectedHandler("chain"));
    },
    "an error handler in the middle of the app": (app, check) => {
      app.get("/x", check);
      app.use(((_err, _req, res, _next) => res.status(500).send("answered here")) as express.ErrorRequestHandler);
      app.get("/x", protectedHandler("after the error handler"));
    },
    "a sub-app that answers its own errors": (app, check) => {
      const sub = express();
      const finish = wireObservabilityFront(sub, "inner");
      sub.get("/x", check);
      finish();
      app.use(sub);
      app.get("/x", protectedHandler("after the sub-app"));
    },
  };

  it.each(Object.entries(late))("ignores a late next() from a check that already failed, in %s", async (_label, build) => {
    let called = false;
    const res = await ask(
      (app) =>
        build(app, async (_req, _res, next) => {
          setTimeout(() => {
            called = true;
            next();
          }, 5);
          throw new Error(MARKER);
        }),
      "/x"
    );
    expect(called).toBe(true);
    expect(ran).toEqual([]);
    expect(res).toMatchObject({ status: 500, complete: true });
    expect(logLines.length).toBeLessThanOrEqual(1);
  });

  it("passes on one failure from a thenable that rejects twice", async () => {
    const seen: string[] = [];
    const res = await ask((app) => {
      app.get("/x", (() => ({
        then: (_ok: unknown, reject: (e: unknown) => void) => {
          reject(new Error("one"));
          reject(new Error("two"));
        },
      })) as unknown as RequestHandler);
      // Answers later, so a second next(err) would reach the handler below first.
      app.use(((err: Error, _req, res, _next) => {
        seen.push(`first:${err.message}`);
        setTimeout(() => res.status(500).send("answered once"), 5);
      }) as express.ErrorRequestHandler);
      app.use(((err: Error, _req, _res, next) => {
        seen.push(`second:${err.message}`);
        next(err);
      }) as express.ErrorRequestHandler);
    }, "/x");
    expect(seen).toEqual(["first:one"]);
    expect(res).toMatchObject({ status: 500, body: "answered once" });
  });

  it("answers and reports once when next(err) is called twice", async () => {
    const before = await errorCount();
    const res = await ask((app) => {
      app.get("/x", (_req, _res, next) => {
        next(new Error("one"));
        next(new Error("two"));
      });
    }, "/x");
    expect(res).toMatchObject({ status: 500, body: FAILED, complete: true });
    expect(logLines).toHaveLength(1);
    expect(await errorCount()).toBe(before + 1);
  });

  it("reports once when next() is called twice and the handler then rejects", async () => {
    const res = await ask((app) => {
      app.get(
        "/x",
        async (_req, _res, next) => {
          next();
          next();
          throw new Error("after");
        },
        protectedHandler("next")
      );
    }, "/x");
    expect(res.status).toBe(200);
    expect(ran).toEqual(["next"]);
    expect(logLines).toHaveLength(1);
  });

  // Every service's own requireAuth, with its session lookup failing uncaught.
  const authFiles = readdirSync(join(ROOT, "services"))
    .map((s) => `services/${s}/src/middleware/requireAuth.ts`)
    .filter((f) => existsSync(join(ROOT, f)));

  it("finds the services' requireAuth files", () => {
    expect(authFiles.length).toBeGreaterThanOrEqual(7);
  });

  it.each(authFiles)("%s: 500 and the handler does not run", async (file) => {
    const exported = (await import(/* @vite-ignore */ join(ROOT, file))) as Record<string, RequestHandler>;
    const checks = Object.keys(exported).filter((name) => /^(authenticate|requireAuth)/.test(name));
    expect(checks).not.toEqual([]);
    for (const name of checks) {
      for (const value of [undefined, "router", new Error(`${MARKER} connection refused`)]) {
        session.mockReset().mockRejectedValue(value);
        const res = await ask((app) => {
          app.get("/x", exported[name], protectedHandler("authed"));
          app.get("/x", protectedHandler("next route"));
        }, "/x", { headers: { authorization: "Bearer org-b-token" } });
        expect(session, name).toHaveBeenCalled();
        expect(res, name).toMatchObject({ status: 500, body: FAILED });
        expect(ran, name).toEqual([]);
      }
    }
    expect(logLines.join("")).not.toContain(MARKER);
  });
});

// ---------------------------------------------------------------------------
describe("statuses and bodies", () => {
  const json: RequestHandler = express.json({ limit: "1kb" });
  const post = (body: string) => ({ method: "POST", body, headers: { "content-type": "application/json" } });

  it.each([
    ["bad JSON", "/x", post("{nope"), 400, BAD],
    ["an oversize body", "/x", post(JSON.stringify({ a: "x".repeat(5000) })), 413, BAD],
    ["a path that cannot be decoded", "/item/%ZZ", {}, 400, BAD],
    ["a refused CORS origin", "/x", { headers: { origin: "https://evil.example" } }, 500, FAILED],
  ])("%s", async (_label, path, opts, status, body) => {
    const res = await ask((app) => {
      app.use(cors({ origin: (o, cb) => (o ? cb(new Error("CORS: not allowed")) : cb(null, true)) }));
      app.use(json);
      app.all("/x", protectedHandler("x"));
      app.get("/item/:id", protectedHandler("item"));
    }, path, opts);
    expect(res.status).toBe(status);
    expect(res.body).toBe(body);
    expect(ran).toEqual([]);
    // A client's mistake is not logged or counted here.
    expect(logLines).toHaveLength(status === 500 ? 1 : 0);
  });

  it.each([
    ["a vendor's statusCode 401", { statusCode: 401 }],
    ["a vendor's status 401", { status: 401 }],
    ["a vendor's statusCode 429 without expose", { statusCode: 429, expose: false }],
    ["expose with a 503", { status: 503, expose: true }],
    ["a URIError with another status", Object.assign(new URIError("x"), { status: 404 })],
  ])("%s becomes 500", async (_label, fields) => {
    const res = await ask((app) => {
      app.get("/x", async () => {
        throw Object.assign(new Error(MARKER), fields);
      });
    }, "/x");
    expect(res).toMatchObject({ status: 500, body: FAILED });
    expect(logLines).toHaveLength(1);
  });

  it("leaves a handler's own answer unchanged", async () => {
    const res = await ask((app) => {
      app.get("/x", async (_req, res) => {
        res.status(409).json({ error: "already exists", id: 7 });
      });
    }, "/x");
    expect(res).toMatchObject({ status: 409, body: '{"error":"already exists","id":7}' });
    expect(logLines).toHaveLength(0);
  });

  it("clears the content headers the handler had set, keeping CORS and the request id", async () => {
    const res = await ask(
      (app) => {
        app.use(cors({ origin: "http://app.test", credentials: true }));
        app.get("/x", async (_req, res) => {
          res.setHeader("Content-Disposition", "attachment; filename=export.csv");
          res.setHeader("Content-Encoding", "gzip");
          res.setHeader("ETag", '"abc"');
          res.setHeader("Cache-Control", "public, max-age=999");
          res.statusMessage = "All good";
          throw new Error("x");
        });
      },
      "/x",
      { headers: { "x-request-id": "req-123", origin: "http://app.test" } }
    );
    expect(res).toMatchObject({ status: 500, body: FAILED });
    expect(res.headers).toMatchObject({
      "access-control-allow-origin": "http://app.test",
      "x-request-id": "req-123",
      "cache-control": "no-store",
      "content-length": String(FAILED.length),
    });
    for (const gone of ["content-disposition", "content-encoding", "etag"]) expect(res.headers[gone]).toBeUndefined();
    expect(JSON.parse(logLines[0]).requestId).toBe("req-123");
  });

  it("lets a 404 pass through two mounted apps to the third", async () => {
    const apps = ["one", "two", "three"].map((name) => {
      const sub = express();
      const finish = wireObservabilityFront(sub, name);
      sub.get(`/${name}`, protectedHandler(name));
      finish();
      return sub;
    });
    const res = await ask((app) => apps.forEach((a) => app.use(a)), "/three");
    expect(res.status).toBe(200);
    expect(ran).toEqual(["three"]);
    expect((await ask((app) => apps.forEach((a) => app.use(a)), "/nowhere")).status).toBe(404);
    expect(logLines).toHaveLength(0);
  });

  it("answers in the app where the error happened, once", async () => {
    const res = await ask((app) => {
      const sub = express();
      const finish = wireObservabilityFront(sub, "inner");
      sub.get("/deals/:id", async () => {
        throw new Error("x");
      });
      finish();
      app.use("/api", sub);
    }, "/API/deals/abc-123");
    expect(res.status).toBe(500);
    expect(logLines).toHaveLength(1);
    expect(JSON.parse(logLines[0])).toMatchObject({ app: "inner", route: "/api/deals/:id" });
    expect(logLines[0]).not.toContain("abc-123");
  });

  it("refuses to start on a router it cannot patch", () => {
    const app = express();
    app.use = (() => app) as typeof app.use; // no router appears
    expect(() => wireObservabilityFront(app, "x")).toThrow(/not supported/);
  });
});

// ---------------------------------------------------------------------------
describe("hostile errors put nothing sensitive in the log or the response", () => {
  const throwing = () => {
    const get = () => {
      throw new Error(`${MARKER} from a getter`);
    };
    const err = {};
    for (const key of ["name", "message", "stack", "code", "status", "statusCode", "expose"]) {
      Object.defineProperty(err, key, { get, enumerable: true });
    }
    return err;
  };
  const revoked = () => {
    const { proxy, revoke } = Proxy.revocable({}, {});
    revoke();
    return proxy;
  };
  const fakeFrames = () => new Error(`${MARKER}\n    at leak (/${MARKER}/a.ts:1:1)\n    at /home/${MARKER}.ts:2:2`);
  const huge = () => new Error(`${MARKER} `.repeat(500_000));
  const oddName = () => Object.assign(new Error("x"), { name: `${MARKER} name\nwith=spaces`, code: { secret: MARKER } });
  const longName = () => Object.assign(new Error("x"), { name: MARKER.repeat(20), code: `${MARKER}@example.com` });
  const reassigned = () => {
    const err = new Error("original");
    void err.stack;
    err.message = `${MARKER} rewritten`;
    err.stack = `Error: ${MARKER} other\n    at /${MARKER}.ts:1:1`;
    return err;
  };
  const noStackHeader = () => Object.assign(new Error(""), { stack: `Error: ${MARKER}\n    at /a/b.ts:1:1` });

  it.each([
    ["throwing getters", throwing],
    ["a revoked proxy", revoked],
    ["fake stack lines in the message", fakeFrames],
    ["a huge message", huge],
    ["an odd name and code", oddName],
    ["a very long name and an email as code", longName],
    ["a message changed after the stack was taken", reassigned],
    ["an empty message over a stack that has one", noStackHeader],
    ["a plain object", () => ({ body: MARKER, headers: { authorization: MARKER } })],
    ["a function", () => Object.assign(() => undefined, { message: MARKER })],
  ])("%s", async (_label, make) => {
    for (const fail of [
      async () => {
        throw make();
      },
      () => {
        throw make();
      },
    ]) {
      logLines.length = 0;
      const res = await ask((app) => app.get("/x", fail as RequestHandler), "/x?token=" + MARKER);
      expect(res).toMatchObject({ status: 500, body: FAILED });
      expect(logLines).toHaveLength(1);
      expect(logLines[0]).not.toContain(MARKER);
      expect(logLines[0].length).toBeLessThan(5000);
    }
  });

  it("does not log a request id or method that is not a plain token", async () => {
    await ask(
      (app) => {
        app.get("/x", async () => {
          throw new Error("x");
        });
      },
      "/x",
      { headers: { "x-request-id": `${MARKER} <script>` } }
    );
    expect(logLines).toHaveLength(1);
    expect(logLines[0]).not.toContain(MARKER);
  });

  it("answers even when the logger and the counter both throw", async () => {
    const { logger } = await import("../shared/src/observability/logger");
    const { errorsCounter } = await import("../shared/src/observability/metrics");
    const log = vi.spyOn(logger, "error").mockImplementation(() => {
      throw new Error("logger down");
    });
    const count = vi.spyOn(errorsCounter, "inc").mockImplementation(() => {
      throw new Error("registry down");
    });
    try {
      const res = await ask((app) => {
        app.get("/x", async () => {
          throw new Error("x");
        });
      }, "/x");
      expect(res).toMatchObject({ status: 500, body: FAILED });
      expect(log).toHaveBeenCalled();
    } finally {
      log.mockRestore();
      count.mockRestore();
    }
  });
});

describe("a reporter that throws", () => {
  it("costs neither the answer nor the process", async () => {
    const report = vi.fn(() => {
      throw new Error("reporter down");
    });
    const app = express();
    const finish = guardApp(app, "unit", report);
    app.get("/x", async () => {
      throw new Error("x");
    });
    app.get("/late", async (_req, _res, next) => {
      next();
      throw new Error("x");
    }, protectedHandler("next"));
    finish();
    const server = await serve(app);
    try {
      expect(await request(server.port, "/x")).toMatchObject({ status: 500, body: FAILED });
      expect((await request(server.port, "/late")).status).toBe(200);
      expect(report).toHaveBeenCalledTimes(2);
    } finally {
      await server.close();
    }
    // And from the process handlers, where a throw would be fatal.
    const events = ["unhandledRejection", "uncaughtException"] as const;
    const installed = Symbol.for("callora.crashGuard.process");
    delete (process as unknown as Record<symbol, unknown>)[installed];
    const before = events.map((e) => process.listeners(e as "uncaughtException"));
    installProcessHandlers("unit", report);
    for (const [i, event] of events.entries()) {
      const added = process.listeners(event as "uncaughtException").filter((l) => !before[i].includes(l));
      expect(added).toHaveLength(1);
      expect(() => added[0](new Error("x"), "uncaughtException")).not.toThrow();
      process.off(event as "uncaughtException", added[0]);
    }
  });
});

describe("describeError", () => {
  it.each([
    ["null", null],
    ["undefined", undefined],
    ["a string", MARKER],
    ["a number", 5],
  ])("never throws for %s", (_label, value) => {
    expect(describeError(value)).toEqual({ errorName: "Error", frames: [] });
  });

  it("keeps the name, the code and only stack locations", () => {
    const err = Object.assign(new TypeError(`${MARKER}\n    at /not/a/frame.ts:9:9`), { code: "P2002" });
    const out = describeError(err);
    expect(out).toMatchObject({ errorName: "TypeError", errorCode: "P2002" });
    expect(out.frames.length).toBeGreaterThan(0);
    expect(out.frames.length).toBeLessThanOrEqual(10);
    for (const frame of out.frames) expect(frame).toMatch(/^(file:\/\/)?\/[^()\s]+:\d+:\d+$/);
    expect(out.frames[0]).toContain("crash-guard-unit");
    expect(JSON.stringify(out)).not.toContain(MARKER);
    expect(JSON.stringify(out)).not.toContain("not/a/frame");
  });

  it("survives a throwing getter", () => {
    const err = Object.defineProperty({}, "name", {
      get() {
        throw new Error("no");
      },
    });
    expect(describeError(err)).toEqual({ errorName: "Error", frames: [] });
  });
});

// ---------------------------------------------------------------------------
describe("handlers that do not fail behave as in plain Express", () => {
  const run = async (mode: "plain" | "guarded") => {
    const { stdout } = await promisify(execFile)(
      process.execPath,
      ["--import", "tsx", join(ROOT, "tests/fixtures/express-parity.ts"), mode],
      { cwd: ROOT, timeout: 30_000 }
    );
    return JSON.parse(stdout.trim().split("\n").pop()!) as Record<string, { status: number; body: string; ran: string[] }>;
  };

  let plain: Awaited<ReturnType<typeof run>>;
  let guarded: Awaited<ReturnType<typeof run>>;
  beforeAll(async () => {
    [plain, guarded] = await Promise.all([run("plain"), run("guarded")]);
  }, 60_000);

  it("gives the same status, body, headers and handler order", () => {
    expect(guarded).toEqual(plain);
  });

  it("the comparison is of real behaviour", () => {
    expect(plain["GET /route/x"]).toMatchObject({ status: 200, body: "second route", ran: ["first", "second"] });
    expect(plain["GET /router/x"]).toMatchObject({ status: 200, body: "outside", ran: ["inside", "outside"] });
    expect(plain["GET /value"]).toMatchObject({ status: 200, body: "value" });
    expect(plain["GET /missing"].status).toBe(404);
    expect(Object.keys(plain).length).toBeGreaterThanOrEqual(12);
  });
});

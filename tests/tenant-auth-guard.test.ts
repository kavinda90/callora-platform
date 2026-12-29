/**
 * CAL-061 guard: a revoked tenant login must not work in any service.
 *
 * Seven services once verified the token's signature and trusted its claims, so
 * a new or copied middleware must not be able to do that again. Both halves list
 * `services/*` from disk:
 *   1. source scan: only allow-listed files may handle tokens or read the
 *      `authorization` header;
 *   2. behaviour: every exported middleware of every `requireAuth.ts` is run
 *      against the rejection cases, with the real shared check and a fake DB.
 *
 * Not covered: a JWT library hidden behind a wrapper; that stays with review. A
 * route mounted with no middleware: see open-routes.test.ts.
 */
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from "vitest";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { inspect } from "node:util";
import jwt from "jsonwebtoken";

const fake = vi.hoisted(() => {
  const state = {
    user: {} as Record<string, unknown>,
    orgStatus: "ACTIVE" as string | null,
    gdprDeletedAt: null as Date | null,
    lookupError: null as Error | null,
  };
  const findUnique = vi.fn(async ({ where, select }: any) => {
    if (state.lookupError) throw state.lookupError;
    if (where.id !== state.user.id) return null;
    // Like Prisma, return only what was selected: a check that forgets a column sees undefined.
    const row: Record<string, unknown> = {};
    for (const key of Object.keys(select)) if (key !== "organization") row[key] = state.user[key];
    if (select.organization) {
      const org: Record<string, unknown> = { status: state.orgStatus, gdprDeletedAt: state.gdprDeletedAt };
      row.organization =
        state.orgStatus === null
          ? null
          : Object.fromEntries(Object.keys(select.organization.select).map((key) => [key, org[key]]));
    }
    return row;
  });
  return { state, findUnique };
});

vi.mock("@callora/shared", async () => {
  const auth = await vi.importActual<Record<string, unknown>>("../shared/src/auth/index.ts");
  return { prisma: { user: { findUnique: fake.findUnique } }, checkTenantSession: auth.checkTenantSession };
});

const ROOT = join(__dirname, "..");
const SECRET = "guard-test-secret-0123456789abcdef";
const NOT_TENANT_FACING = new Set(["api-gateway", "platform-service"]);

const services = readdirSync(join(ROOT, "services")).filter((name) =>
  statSync(join(ROOT, "services", name)).isDirectory()
);
const middlewareFile = (service: string) => join(ROOT, "services", service, "src/middleware/requireAuth.ts");
const guarded = services.filter((s) => !NOT_TENANT_FACING.has(s));

// ---------------------------------------------------------------------------
// 1. Source scan
// ---------------------------------------------------------------------------

/** Files that may import a JWT library or call `verifyTenantToken`, and why. */
const TOKEN_HANDLERS: Record<string, string> = {
  "shared/src/auth/index.ts": "the shared check itself",
  "shared/src/index.ts": "exports it",
  "services/api-gateway/src/middleware/tenantAuth.ts": "signature check only; each service checks again",
  "services/platform-service/src/middleware/platformAuth.ts": "platform JWTs, not tenant logins",
  "services/platform-service/src/routes/impersonate.ts": "signs impersonation tokens",
  "services/notification-service/src/lib/ownEmails.ts": "signs unsubscribe links",
  "services/notification-service/src/lib/unsubscribe.ts": "signs unsubscribe links",
  "services/notification-service/src/routes/emailCompliance.ts": "verifies unsubscribe links",
};

/** Files other than `requireAuth.ts` that may read an incoming `authorization` header, and why. */
const HEADER_READERS: Record<string, string> = {
  "services/api-gateway/src/middleware/tenantAuth.ts": "signature check only; each service checks again",
  "services/lead-service/src/middleware/apiKeyAuth.ts": "cal_ API keys",
  "services/notification-service/src/middleware/platformAdmin.ts": "shared admin token",
  "services/platform-service/src/middleware/platformAuth.ts": "platform JWTs",
};

const HANDLES_TOKENS = /(?:from\s*|require\(\s*|import\(\s*|import\s+)["'](?:jsonwebtoken|jose)["']|\bverifyTenantToken\b/;
const READS_AUTHORIZATION =
  /\.headers\s*(?:\??\.\s*authorization\b|(?:\?\.)?\[\s*["'`]authorization["'`]\s*\])|\.(?:header|get)\(\s*["'`]authorization["'`]\s*\)|\{[^{}]*\bauthorization\b[^{}]*\}\s*=\s*[\w.]*headers\b/i;
const isMiddleware = (path: string) => /^services\/[^/]+\/src\/middleware\/requireAuth\.ts$/.test(path);

function scan(files: { path: string; source: string }[]) {
  const offenders: string[] = [];
  for (const { path, source } of files) {
    if (HANDLES_TOKENS.test(source) && !(path in TOKEN_HANDLERS)) offenders.push(`${path}: handles tokens`);
    if (READS_AUTHORIZATION.test(source) && !isMiddleware(path) && !(path in HEADER_READERS)) {
      offenders.push(`${path}: reads the authorization header`);
    }
  }
  return offenders;
}

function* sourceFiles(dir: string): Generator<string> {
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir)) {
    if (["node_modules", "dist", "__tests__"].includes(name)) continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) yield* sourceFiles(p);
    else if (/\.(ts|tsx|js|mjs|cjs)$/.test(name) && !/\.test\./.test(name)) yield p;
  }
}

function productionSources() {
  const packages = ["services", "bundles"].flatMap((base) => readdirSync(join(ROOT, base)).map((pkg) => join(base, pkg)));
  return [...packages, "shared"]
    .flatMap((pkg) => [...sourceFiles(join(ROOT, pkg, "src"))])
    .map((file) => ({ path: relative(ROOT, file), source: readFileSync(file, "utf8") }))
    .filter(({ path }) => !path.startsWith("shared/src/prisma/generated/"));
}

describe("tenant tokens are only accepted through the shared check (source scan)", () => {
  it("every tenant-facing service has src/middleware/requireAuth.ts", () => {
    expect(guarded.length).toBeGreaterThanOrEqual(8);
    expect(guarded.filter((s) => !existsSync(middlewareFile(s)))).toEqual([]);
  });

  it("no file outside the allow-lists handles tokens or reads the authorization header", () => {
    expect(scan(productionSources())).toEqual([]);
  });

  it("has no allow-list entry for a file that is gone", () => {
    const listed = [...Object.keys(TOKEN_HANDLERS), ...Object.keys(HEADER_READERS)];
    expect(listed.filter((p) => !existsSync(join(ROOT, p)))).toEqual([]);
  });

  // CAL-070: it lets a marked organisation through, so a new user of it needs review.
  it("only auth-service's /api/me router skips the organisation status", () => {
    const users = productionSources()
      .filter(({ source }) => source.includes("requireAuthAnyOrgStatus"))
      .map(({ path }) => path);
    expect(users.sort()).toEqual([
      "services/auth-service/src/middleware/requireAuth.ts",
      "services/auth-service/src/routes/me.ts",
    ]);
  });

  it.each([
    ['import jwt from "jsonwebtoken";\njwt.verify(t, s);'],
    ['const jwt = require("jsonwebtoken");'],
    ['const { jwtVerify } = await import("jose");'],
    ['import { verifyTenantToken } from "@callora/shared";'],
    ["const h = req.headers.authorization;"],
    ['const h = req.headers["authorization"];'],
    ['const h = req.header("Authorization");'],
    ["const { authorization } = req.headers;"],
  ])("catches a hand-rolled check: %s", (source) => {
    expect(scan([{ path: "services/new-service/src/routes/x.ts", source }])).toHaveLength(1);
  });

  it("ignores outgoing Authorization headers", () => {
    const source = "await fetch(url, { headers: { Authorization: `Bearer ${key}` } });";
    expect(scan([{ path: "services/new-service/src/lib/vendor.ts", source }])).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// 2. Behaviour of every service's real middleware
// ---------------------------------------------------------------------------

/**
 * Middlewares a marked organisation passes: one with no organisation-status rule
 * at all, and the privacy routes', which admits its ADMIN to finish the deletion
 * (crm-service `privacyDeletion.test.ts` covers who else is refused there).
 */
const ANY_ORG_STATUS = new Set([
  "auth-service:requireAuthAnyOrgStatus",
  "crm-service:authenticatePrivacy",
]);

type Middleware = (req: any, res: any, next: () => void) => Promise<unknown>;

const USER = {
  id: "user-a",
  organizationId: "org-a",
  role: "ADMIN",
  tokenVersion: 0,
  emailVerified: true,
};

function sign(
  overrides: Record<string, unknown> = {},
  options: { secret?: string; expiresIn?: number } = {}
): string {
  const claims = {
    userId: "user-a",
    organizationId: "org-a",
    email: "a@acme.test",
    role: "ADMIN",
    tokenVersion: 0,
    ...overrides,
  };
  return jwt.sign(claims, options.secret ?? SECRET, { expiresIn: options.expiresIn ?? 600 });
}

async function run(middleware: Middleware, token: string | undefined, next = vi.fn()) {
  const req: any = { headers: token === undefined ? {} : { authorization: `Bearer ${token}` } };
  const res: any = { statusCode: 200, body: undefined };
  res.status = vi.fn((code: number) => ((res.statusCode = code), res));
  res.json = vi.fn((body: unknown) => ((res.body = body), res));
  await middleware(req, res, next);
  return { req, res, next };
}

let logged: unknown[][] = [];

beforeEach(() => {
  process.env.NEXTAUTH_SECRET = SECRET;
  fake.state.user = { ...USER };
  fake.state.orgStatus = "ACTIVE";
  fake.state.gdprDeletedAt = null;
  fake.state.lookupError = null;
  fake.findUnique.mockClear();
  logged = [];
  for (const level of ["log", "warn", "error", "info", "debug"] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => void logged.push(args));
  }
});
afterEach(() => vi.restoreAllMocks());

describe.each(guarded.filter((s) => existsSync(middlewareFile(s))))("%s requireAuth.ts", (service) => {
  let middlewares: [string, Middleware][] = [];

  beforeAll(async () => {
    const module: Record<string, unknown> = await import(/* @vite-ignore */ middlewareFile(service));
    middlewares = Object.entries(module).filter(
      (entry): entry is [string, Middleware] => typeof entry[1] === "function" && entry[1].length === 3
    );
  });

  /** Runs `check` against every exported middleware, naming the one that fails. */
  async function each(check: (middleware: Middleware, name: string) => Promise<void>) {
    expect(middlewares.length, "no exported (req, res, next) middleware found").toBeGreaterThan(0);
    for (const [name, middleware] of middlewares) await check(middleware, name);
  }

  async function expectAccepted(middleware: Middleware, name: string, token = sign()) {
    const { req, res, next } = await run(middleware, token);
    expect(next, `${name} must accept a current token`).toHaveBeenCalledTimes(1);
    expect(res.status).not.toHaveBeenCalled();
    return req;
  }

  async function expectRefused(middleware: Middleware, name: string, token: string | undefined, status = 401) {
    const { req, res, next } = await run(middleware, token);
    expect(res.statusCode, `${name} status`).toBe(status);
    expect(next, `${name} must not call next()`).not.toHaveBeenCalled();
    expect(req.user, `${name} must not set req.user`).toBeUndefined();
    return res;
  }

  it("accepts a current token and puts its claims on req.user", () =>
    each(async (middleware, name) => {
      const req = await expectAccepted(middleware, name);
      expect(req.user).toMatchObject({
        userId: "user-a",
        organizationId: "org-a",
        email: "a@acme.test",
        role: "ADMIN",
        tokenVersion: 0,
      });
      expect(fake.findUnique).toHaveBeenLastCalledWith(expect.objectContaining({ where: { id: "user-a" } }));
    }));

  it.each([
    ["an older tokenVersion", { tokenVersion: 1 }],
    ["a newer tokenVersion", { tokenVersion: 3 }],
    ["another organisation", { tokenVersion: 2, organizationId: "org-b" }],
    ["a role the user does not have", { tokenVersion: 2, role: "MEMBER" }],
    ["an unknown userId", { tokenVersion: 2, userId: "nobody" }],
  ])("refuses %s", (_label, claims) =>
    each(async (middleware, name) => {
      fake.state.user = { ...USER, tokenVersion: 2 };
      await expectAccepted(middleware, name, sign({ tokenVersion: 2 }));
      const res = await expectRefused(middleware, name, sign(claims));
      expect(res.body).toEqual({ error: "Unauthorized: Token revoked" });
    })
  );

  // The stored version is 0 here, so "missing means 0" would be accepted.
  it.each([
    ["no userId", { userId: undefined }],
    ["an empty userId", { userId: "" }],
    ["a non-string userId", { userId: 7 }],
    ["no organizationId", { organizationId: undefined }],
    ["no role", { role: undefined }],
    ["no tokenVersion", { tokenVersion: undefined }],
    ["a string tokenVersion", { tokenVersion: "0" }],
    ["a null tokenVersion", { tokenVersion: null }],
    ["the shape of an unsubscribe token", {
      userId: undefined, organizationId: undefined, role: undefined, tokenVersion: undefined,
      orgId: "org-a", contactId: "c1", purpose: "unsubscribe",
    }],
  ])("refuses %s without querying", (_label, claims) =>
    each(async (middleware, name) => {
      await expectAccepted(middleware, name);
      fake.findUnique.mockClear();
      await expectRefused(middleware, name, sign(claims));
      expect(fake.findUnique, `${name} queried before validating claims`).not.toHaveBeenCalled();
    })
  );

  it.each([
    ["no token", () => undefined],
    ["a wrong signature", () => sign({}, { secret: "attacker-secret" })],
    ["an expired token", () => sign({}, { expiresIn: -10 })],
    ["a token that is not a JWT", () => "not.a.jwt"],
  ])("refuses %s without querying", (_label, token) =>
    each(async (middleware, name) => {
      await expectAccepted(middleware, name);
      fake.findUnique.mockClear();
      await expectRefused(middleware, name, token());
      expect(fake.findUnique).not.toHaveBeenCalled();
    })
  );

  it("refuses a user whose organisation is gone", () =>
    each(async (middleware, name) => {
      await expectAccepted(middleware, name);
      fake.state.orgStatus = null;
      await expectRefused(middleware, name, sign());
      fake.state.orgStatus = "ACTIVE";
    }));

  // CAL-070: an organisation that is being deleted is closed, whatever its status.
  it.each(["ACTIVE", "TRIAL"])("answers 402 to a marked %s organisation", (status) =>
    each(async (middleware, name) => {
      if (ANY_ORG_STATUS.has(`${service}:${name}`)) return;
      fake.state.orgStatus = status;
      fake.state.gdprDeletedAt = null;
      await expectAccepted(middleware, name);
      fake.state.gdprDeletedAt = new Date("2026-12-25T00:00:00.000Z");
      await expectRefused(middleware, name, sign(), 402);
    })
  );

  it("answers 503 when the lookup fails, leaking the error to neither the body nor the logs", () =>
    each(async (middleware, name) => {
      await expectAccepted(middleware, name);
      fake.state.lookupError = Object.assign(new Error("pool timeout MARKER-s3cr3t"), {
        name: "PrismaClientKnownRequestError",
        code: "P2024",
        meta: { detail: "MARKER-s3cr3t" },
      });
      logged = [];
      const res = await expectRefused(middleware, name, sign(), 503);
      expect(res.body).toEqual({ error: "Service temporarily unavailable" });
      expect(inspect(logged, { depth: 6 })).not.toContain("MARKER");
      expect(inspect(logged, { depth: 6 })).toContain("P2024");
      fake.state.lookupError = null;
    }));

  it.each([
    ["a login token", {}],
    ["an impersonation token", { impersonatedBy: "platform-user-1" }],
  ])("refuses %s on the next request after the version is bumped (no cache)", (_label, extra) =>
    each(async (middleware, name) => {
      fake.state.user = { ...USER };
      const token = sign(extra);
      const req = await expectAccepted(middleware, name, token);
      expect(req.user).toMatchObject(extra);
      fake.state.user = { ...USER, tokenVersion: 1 };
      await expectRefused(middleware, name, token);
    })
  );

  it("answers 500 without NEXTAUTH_SECRET", () =>
    each(async (middleware, name) => {
      const token = sign();
      await expectAccepted(middleware, name, token);
      delete process.env.NEXTAUTH_SECRET;
      await expectRefused(middleware, name, token, 500);
      process.env.NEXTAUTH_SECRET = SECRET;
    }));

  it("does not report a later handler's error as an auth failure", () =>
    each(async (middleware, name) => {
      const boom = new Error("handler failed");
      const next = vi.fn(() => {
        throw boom;
      });
      const res: any = { status: vi.fn(() => res), json: vi.fn(() => res) };
      const req: any = { headers: { authorization: `Bearer ${sign()}` } };
      await expect(middleware(req, res, next), name).rejects.toBe(boom);
      expect(res.status).not.toHaveBeenCalled();
    }));
});

// ---------------------------------------------------------------------------
// 3. CAL-071: which gates let a blocked organisation in, by name
// ---------------------------------------------------------------------------

/**
 * Every exported gate an ADMIN of a blocked organisation (not marked for
 * deletion) gets through. Adding one opens part of the API to customers who
 * don't pay: it needs the architect's and security's word.
 */
const ADMITS: Record<"PAST_DUE" | "SUSPENDED", string[]> = {
  PAST_DUE: [
    "auth-service:requireAuth", // developer keys and audit log, as before CAL-071
    "auth-service:requireAuthAllowUnverified",
    "auth-service:requireAuthAnyOrgStatus",
    "billing-service:authenticateBilling",
    "crm-service:authenticatePrivacy", // download or delete the data (D-033)
  ],
  SUSPENDED: ["auth-service:requireAuthAnyOrgStatus", "crm-service:authenticatePrivacy"],
};

async function exportedGates(): Promise<[string, Middleware][]> {
  const gates: [string, Middleware][] = [];
  for (const service of guarded) {
    const module: Record<string, unknown> = await import(/* @vite-ignore */ middlewareFile(service));
    for (const [name, value] of Object.entries(module)) {
      if (typeof value === "function" && value.length === 3) gates.push([`${service}:${name}`, value as Middleware]);
    }
  }
  return gates;
}

describe("gates that admit a blocked organisation (CAL-071)", () => {
  async function admitting(status: string, role = "ADMIN") {
    fake.state.orgStatus = status;
    fake.state.user = { ...USER, role };
    const admitted: string[] = [];
    for (const [name, gate] of await exportedGates()) {
      const { next } = await run(gate, sign({ role }));
      if (next.mock.calls.length > 0) admitted.push(name);
    }
    return admitted.sort();
  }

  it("control: every gate admits an ADMIN of an ACTIVE organisation", async () => {
    const all = (await exportedGates()).map(([name]) => name).sort();
    expect(all).toContain("billing-service:authenticateBilling");
    expect(all).toContain("auth-service:requireAuthNotBlocked");
    expect(await admitting("ACTIVE")).toEqual(all);
  });

  it.each(Object.entries({ ...ADMITS, CANCELED: ADMITS.SUSPENDED }))("%s is admitted by exactly these", async (status, names) => {
    expect(await admitting(status)).toEqual(names);
  });

  it("the billing and privacy gates refuse a blocked MEMBER and VIEWER", async () => {
    for (const role of ["MEMBER", "VIEWER"]) {
      for (const status of ["PAST_DUE", "SUSPENDED", "CANCELED"]) {
        const admitted = await admitting(status, role);
        expect(admitted).not.toContain("billing-service:authenticateBilling");
        expect(admitted).not.toContain("crm-service:authenticatePrivacy");
      }
    }
  });
});

/**
 * `router.<method>("path", ...)` declarations of a file that name `gate`, and any
 * other mention of it: an import or a definition is expected, anything else
 * (`router.use`, an alias, an array of middlewares) shows up as `other`.
 */
function gateUses(source: string, gate: string) {
  const code = source.replace(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, "");
  const routes: string[] = [];
  let rest = code
    .replace(/^import[^;]*;/gm, "")
    .replace(new RegExp(`export (?:const|async function|function) ${gate}\\b`), "");
  const declaration =
    /\b\w*[rR]outer\s*\.\s*(get|post|put|patch|delete|all)\(\s*["'`]([^"'`]*)["'`]\s*,((?:\s*[\w.]+(?:\([^()]*(?:\{[^{}]*\})?[^()]*\))?\s*,)*)/g;
  for (const [, method, path, middlewares] of code.matchAll(declaration)) {
    const uses = middlewares.match(new RegExp(`\\b${gate}\\b`, "g"))?.length ?? 0;
    if (uses === 0) continue;
    routes.push(`${method.toUpperCase()} ${path}`);
    rest = rest.replace(new RegExp(`\\b${gate}\\b`), "");
  }
  return { routes, other: rest.match(new RegExp(`\\b${gate}\\b`, "g"))?.length ?? 0 };
}

describe("where the CAL-071 gates are used (source scan)", () => {
  it.each([
    [
      "authenticateBilling",
      "services/billing-service/src/middleware/requireAuth.ts",
      { "services/billing-service/src/routes/billing.ts": ["GET /owed", "GET /plan", "POST /checkout", "POST /portal", "POST /sync"] },
    ],
    [
      "requireAuthNotBlocked",
      "services/auth-service/src/middleware/requireAuth.ts",
      {
        "services/auth-service/src/routes/invitations.ts": ["DELETE /:id", "GET /", "POST /", "POST /:id/resend"],
        "services/auth-service/src/routes/me.ts": ["PATCH /business-profile", "POST /provisioning/retry", "POST /provisioning/start"],
      },
    ],
  ])("%s guards only its own routes", (gate, definedIn, usedIn: Record<string, string[]>) => {
    const users = productionSources().filter(({ source }) => new RegExp(`\\b${gate}\\b`).test(source));
    expect(users.map(({ path }) => path).sort()).toEqual([definedIn, ...Object.keys(usedIn)].sort());

    const uses = Object.fromEntries(users.map(({ path, source }) => [path, gateUses(source, gate)]));
    expect(uses[definedIn]).toEqual({ routes: [], other: 0 });
    for (const [path, routes] of Object.entries(usedIn)) {
      expect(uses[path].routes.sort(), path).toEqual(routes);
      expect(uses[path].other, path).toBe(0);
    }
  });

  it("authenticatePrivacy guards the three privacy routes and nothing else", () => {
    const users = productionSources().filter(({ source }) => /\bauthenticatePrivacy\b/.test(source));
    const routes = "services/crm-service/src/routes/privacy.ts";
    expect(users.map(({ path }) => path).sort()).toEqual(["services/crm-service/src/middleware/requireAuth.ts", routes].sort());
    const { source } = users.find(({ path }) => path === routes)!;
    expect([...source.matchAll(/^router\.(\w+)\(\s*"([^"]+)",\s*requireRole\("ADMIN"\)/gm)].map((m) => `${m[1]} ${m[2]}`)).toEqual([
      "get /status", "get /export", "delete /delete",
    ]);
    expect(source.match(/^router\.\w+\(/gm)).toHaveLength(4); // those and `router.use(authenticatePrivacy)`
  });

  it.each([
    ['router.use(gate);', { routes: [], other: 1 }],
    ['const g = gate;\nrouter.get("/x", g, h);', { routes: [], other: 1 }],
    ['router.get("/x", [gate], h);', { routes: [], other: 1 }],
    ['router.post(\n  "/y",\n  express.json(),\n  gate,\n  requireRole("ADMIN"),\n  async () => {});', { routes: ["POST /y"], other: 0 }],
  ])("reads %j", (source, expected) => {
    expect(gateUses(source, "gate")).toEqual(expected);
  });
});

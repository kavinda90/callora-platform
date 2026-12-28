// Shared by the *.isolation / tenant-isolation checks: two customers with the same
// rows on a real Postgres. Every signed-in route of one built service is called as
// customer A with B's ids, then the same request as B, so that a refusal can't pass
// because the request was wrong. See runIsolationCheck at the end.
//
// A route without a case fails the check. It never skips: without a local
// DATABASE_URL it exits 1. It removes its rows, unless it runs out of time.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import { inspect, isDeepStrictEqual } from "node:util";

const require = createRequire(import.meta.url);
// Nothing here may leave this machine.
const guard = require("../_setup/network-guard.cjs");

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const CHILD_TIMEOUT_MS = 100_000;
export const NOT_FOUND = 404;
const SERVICES = ["auth", "campaign", "lead", "calling", "crm", "billing", "platform", "notification", "analytics"];

function refuse(prefix, reason) {
  console.error(`${prefix}: FAILED: ${reason}`);
  process.exit(1);
}

// Checked before anything is loaded: the Prisma client reads env files on load.
function assertLocalDatabase(prefix) {
  const raw = process.env.DATABASE_URL;
  if (!raw) refuse(prefix, "DATABASE_URL is not set");
  let url;
  try {
    url = new URL(raw);
  } catch {
    refuse(prefix, "DATABASE_URL is not a URL");
  }
  // A `host` query parameter overrides the host in the authority part.
  if (!LOCAL_HOSTS.has(url.hostname) || url.searchParams.has("host")) {
    refuse(prefix, "DATABASE_URL must point at localhost; this check writes and deletes rows");
  }
}

function parent({ prefix, self, env = {} }) {
  const hex = () => randomBytes(24).toString("hex");
  const child = spawnSync(process.execPath, [self], {
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      DATABASE_URL: process.env.DATABASE_URL,
      ISOLATION_CHECK_CHILD: "1",
      NODE_ENV: "test",
      LOG_LEVEL: "silent",
      NEXTAUTH_SECRET: hex(),
      INTERNAL_SERVICE_TOKEN: hex(),
      SECRETS_BACKEND: "env",
      // Not local, so a request to one needs a stand-in or fails the check.
      ...Object.fromEntries(SERVICES.map((name) => [`${name.toUpperCase()}_SERVICE_URL`, `http://${name}.test`])),
      // Nothing listens there: no Redis is used, and none that happens to run is touched.
      REDIS_URL: "redis://127.0.0.1:1",
      ...env,
    },
    stdio: "inherit",
    timeout: CHILD_TIMEOUT_MS,
    killSignal: "SIGKILL",
  });
  if (child.error?.code === "ETIMEDOUT") refuse(prefix, `not finished within ${CHILD_TIMEOUT_MS / 1000}s`);
  if (child.status !== 0) refuse(prefix, `exit status ${child.status ?? child.signal}`);
  console.log(`${prefix}: PASSED`);
}

/** Every route of an Express 4 app, as "METHOD /path". Fails on a handler on a path that it can't list, except as many as `middlewareOn` has for the path. */
function routesOf(app, middlewareOn) {
  const found = new Set();
  const handlers = {};
  const visit = (stack, prefix) => {
    for (const layer of stack) {
      if (layer.route) {
        const path = (prefix + layer.route.path).replace(/\/+$/, "") || "/";
        for (const method of Object.keys(layer.route.methods)) found.add(`${method.toUpperCase()} ${path}`);
        continue;
      }
      // "^\/api\/contacts\/?(?=\/|$)" → "/api/contacts"
      const mount = layer.regexp.fast_slash
        ? ""
        : layer.regexp.source.replace("\\/?(?=\\/|$)", "").replace(/^\^/, "").replace(/\\\//g, "/").replace(/\\-/g, "-");
      assert.match(mount, /^[\w/-]*$/, `can't read a mount path: ${layer.regexp}`);
      if (layer.name === "router") visit(layer.handle.stack, prefix + mount);
      else {
        assert.notEqual(layer.name, "mounted_app", `an app inside the app: ${prefix + mount}`);
        if (mount) handlers[prefix + mount] = (handlers[prefix + mount] ?? 0) + 1;
      }
    }
  };
  visit(app._router.stack, "");
  assert.deepEqual(handlers, middlewareOn, "handlers on a path that aren't routes");
  return found;
}

/** The queue client logs every failed Redis connection; that would bury a failure. */
function muteRedisNoise() {
  for (const method of ["error", "warn", "log"]) {
    const print = console[method].bind(console);
    console[method] = (...args) => {
      if (!/ECONNREFUSED/.test(inspect(args))) print(...args);
    };
  }
}

async function child({ prefix, service, seed, routes, elsewhere, vendorAnswer, unmarked, noSession = [], prepare, cases, cleanUpFirst, sentFor, middlewareOn = {}, asksForInternalToken = false }) {
  muteRedisNoise();
  const { prisma: db, signTenantAccessToken } = require("../../shared/dist/index.js");
  const { Prisma } = require("../../shared/dist/prisma/generated");
  const run = `t${randomBytes(5).toString("hex")}`;
  const org = { a: `${run}-orga`, b: `${run}-orgb` };
  const failures = [];
  const check = async (name, fn) => {
    try {
      await fn();
    } catch (err) {
      failures.push(name);
      console.error(`FAIL ${name}\n     ${String(err.message).split("\n").slice(0, 6).join("\n     ")}`);
    }
  };

  // Stand-ins for vendors and other services. Anything else is stopped and fails the check at the end.
  const vendor = [];
  const unexpected = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const address = input instanceof Request ? input.url : String(input);
    const url = URL.canParse(address) ? new URL(address) : null;
    if (url && LOCAL_HOSTS.has(url.hostname)) return realFetch(input, init);
    // A `Request` has its body and headers inside, where they aren't searched.
    let answer;
    try {
      answer = url && !(input instanceof Request) && vendorAnswer?.(url, init);
    } catch (err) {
      // The service may swallow it, but the check must not.
      unexpected.push(`${url.pathname}: ${err.message}`);
      throw err;
    }
    if (!answer) {
      unexpected.push(url?.hostname ?? "an address that can't be read");
      throw new Error("an unexpected vendor");
    }
    vendor.push(`${init?.method ?? "GET"} ${url.pathname}${url.search} ${JSON.stringify(init?.headers)} ${init?.body ?? ""}`);
    return new Response(JSON.stringify(answer), { status: 200, headers: { "content-type": "application/json" } });
  };

  /** Both customers have the same rows. Every value of B's names B, to be found in an answer. */
  async function seedSide(side) {
    const organizationId = org[side];
    const mark = `${run}only${side}`;
    const id = (what) => `${mark}-${what}`;
    const phone = (n) => `+1415555${side === "a" ? "1" : "2"}${String(n).padStart(3, "0")}`;
    await db.organization.create({
      data: { id: organizationId, name: `${mark} name`, status: "ACTIVE", zapierTriggerToken: id("zapier") },
    });
    await db.user.create({
      data: { id: id("user"), email: `${mark}@example.test`, password: "x", name: `${mark} user`, role: "ADMIN", organizationId, emailVerified: true },
    });
    const ids = await seed({ db, run, organizationId, mark, id, phone });
    return {
      mark,
      token: signTenantAccessToken({ userId: id("user"), organizationId, email: `${mark}@example.test`, role: "ADMIN", tokenVersion: 0 }),
      ids: { user: id("user"), org: organizationId, ...ids },
    };
  }

  const tenantModels = Prisma.dmmf.datamodel.models.filter((m) => m.fields.some((f) => f.name === "organizationId"));
  const delegate = (name) => db[name[0].toLowerCase() + name.slice(1)];
  /** All rows of one customer, in every table. */
  async function rowsOf(organizationId) {
    const rows = { Organization: await db.organization.findMany({ where: { id: organizationId } }) };
    const read = async (name, where) => {
      rows[name] = (await delegate(name).findMany({ where })).sort((x, y) => (JSON.stringify(x) < JSON.stringify(y) ? -1 : 1));
    };
    await Promise.all([
      ...tenantModels.map((m) => read(m.name, { organizationId })),
      ...Object.entries(CHILDREN).map(([name, parent]) => read(name, { [parent]: { organizationId } })),
    ]);
    return rows;
  }
  /** Tables that name no customer themselves. */
  const CHILDREN = {
    CallLog: "lead", CoachingInsight: "digest", ColdEmailSender: "domain", ColdSequenceStep: "sequence", EmailCampaignList: "campaign",
    EmailRecipientListMember: "list", NumberReputationCheck: "number", OutreachStep: "sequence", PasswordResetToken: "user", PromptShadowResult: "shadowRun",
  };
  const changed = (before, after) => Object.keys(before).filter((name) => !isDeepStrictEqual(before[name], after[name]));

  async function cleanUp() {
    const where = { organizationId: { in: Object.values(org) } };
    await cleanUpFirst?.({ db, run, where });
    // Children first: a table whose rows are still used is tried again.
    let left = tenantModels.map((m) => m.name);
    for (let round = 0; left.length && round < 8; round++) {
      const blocked = [];
      for (const name of left) await delegate(name).deleteMany({ where }).catch(() => blocked.push(name));
      left = blocked;
    }
    assert.deepEqual(left, [], "tables that couldn't be cleaned up");
    await db.organization.deleteMany({ where: { id: { in: Object.values(org) } } });
  }

  let server;
  try {
    const { createApp } = require(`../../services/${service}/dist/app.js`);
    const app = createApp();
    server = app.listen(0, "127.0.0.1");
    await new Promise((done) => server.once("listening", done));
    const base = `http://127.0.0.1:${server.address().port}`;

    const actual = routesOf(app, middlewareOn);
    const listed = new Set([...routes.map(([route]) => route), ...Object.keys(elsewhere)]);
    await check(`every route of ${service} has a case`, () => {
      assert.ok(actual.size > 3, `only ${actual.size} routes found`);
      assert.deepEqual([...actual].filter((r) => !listed.has(r)), [], "routes without a case");
      assert.deepEqual([...listed].filter((r) => !actual.has(r)), [], "cases for routes that don't exist");
    });

    // B first: a lookup without its filter usually finds the oldest row, and must not find A's own.
    const b = await seedSide("b");
    const a = await seedSide("a");
    await prepare?.({ db, org, a, b });

    async function send(caller, route, { params = {}, query = {}, body } = {}, headers = {}) {
      const [method, path] = route.split(" ");
      const url = new URL(base + path.replace(/:(\w+)/g, (_m, name) => encodeURIComponent(params[name])));
      for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
      const res = await realFetch(url, {
        method,
        signal: AbortSignal.timeout(20_000),
        headers: {
          ...(caller && { authorization: `Bearer ${caller}` }),
          ...(body !== undefined && !(body instanceof FormData) && { "content-type": "application/json" }),
          ...headers,
        },
        ...(body !== undefined && { body: body instanceof FormData ? body : JSON.stringify(body) }),
      });
      return { status: res.status, text: await res.text() };
    }
    /** Work that a route leaves running after its answer. */
    const settle = () => new Promise((done) => setTimeout(done, 40));

    let before = await rowsOf(org.b);
    assert.ok(Object.values(before).flat().length >= 5, "customer B has rows to protect");

    const ofB = (text) => text.includes(b.mark) || text.includes(org.b);

    /** After a request of A's: B's rows are as before, and nothing of B's was given to A. */
    async function assertUntouched(answer, asked) {
      await settle();
      const after = await rowsOf(org.b);
      const sent = vendor.splice(0);
      const differs = changed(before, after);
      before = after; // One leak must not fail every case after it.
      assert.deepEqual(differs, [], "tables in which customer B's rows changed");
      assert.ok(!ofB(answer), `customer B's data is in the answer to ${asked}`);
      assert.ok(!ofB(JSON.stringify(await rowsOf(org.a))), "a row of customer A's names B or its data");
      assert.ok(!sent.some(ofB), "B's data or token was sent out for A");
    }
    /** Another user of the same customer. */
    const tokenOf = (who, userId, role) =>
      signTenantAccessToken({ userId, organizationId: who.ids.org, email: `${userId}@example.test`, role, tokenVersion: 0 });
    // Whoever asks, naming another organisation must change nothing.
    const asB = { "x-organization-id": org.b, "x-org-id": org.b };
    const namingB = (request) => ({ ...request, query: { ...request.query, organizationId: org.b, orgId: org.b } });

    await cases?.({ check, db, org, a, b, send, settle, vendor, assertUntouched, tokenOf });
    before = await rowsOf(org.b);
    vendor.length = 0;

    for (const [n, [route, request, expected]] of routes.entries()) {
      await check(`A with B's ids: ${route} (${n + 1})`, async () => {
        const { status, text } = await send(a.token, route, namingB(request(b.ids, a.ids)), asB);
        let wrong;
        if (status !== expected) wrong = `${status} instead of ${expected}: ${text.slice(0, 200)}`;
        await assertUntouched(text, route);
        assert.equal(wrong, undefined);
      });
    }

    await check("A's user in a token that names B: 401", async () => {
      const [route, request] = routes[0];
      const token = signTenantAccessToken({ userId: a.ids.user, organizationId: org.b, email: "x", role: "ADMIN", tokenVersion: 0 });
      const { status, text } = await send(token, route, request(a.ids, a.ids));
      assert.equal(status, 401, text.slice(0, 200));
      await assertUntouched(text, route);
    });

    await check("nobody signed in: 401 on every route with a session", async () => {
      for (const [route, request] of routes) {
        if (noSession.includes(route)) continue;
        assert.equal((await send(null, route, request(b.ids, b.ids))).status, 401, route);
      }
      await assertUntouched("", "requests without a session");
    });

    if (asksForInternalToken) {
      const internal = Object.keys(elsewhere).filter((route) => route.includes(" /internal/"));
      await check("internal routes refuse a customer, and a wrong internal token", async () => {
        for (const route of internal) {
          const request = route.startsWith("GET ") ? {} : { body: { organizationId: org.b, orgId: org.b } };
          for (const headers of [{}, { "x-internal-token": "wrong" }]) {
            const { status, text } = await send(a.token, route, request, headers);
            assert.equal(status, 401, `${route}: ${text.slice(0, 200)}`);
          }
        }
        await assertUntouched("", "internal routes");
      });
    }

    // The same requests as B. Without this, a wrong id or body would look like a refusal.
    for (const [n, [route, request, , expected]] of routes.entries()) {
      await check(`B with its own ids: ${route} (${n + 1})`, async () => {
        const { status, text } = await send(b.token, route, request(b.ids, b.ids));
        assert.equal(status, expected, text.slice(0, 200));
        if (route.startsWith("GET ") && !unmarked.test(route)) {
          assert.ok(text.includes(b.mark), "B doesn't see its own data, so A's answer proves nothing");
        }
        await settle();
      });
    }
    if (vendorAnswer) {
      await check("the stand-in was asked for B", () =>
        assert.ok(vendor.some(sentFor ? (sent) => sent.includes(sentFor(b)) : ofB), "nothing of B's was sent"));
    }
    assert.deepEqual(unexpected, [], "vendors without a stand-in");
    assert.deepEqual(guard.take(), [], "connections that would have left this machine");
    console.log(`${prefix}: ${routes.length} requests on ${listed.size - Object.keys(elsewhere).length} routes`);
  } catch (err) {
    failures.push("outside a case");
    console.error(err.stack ?? err);
  } finally {
    server?.closeAllConnections();
    server?.close();
    try {
      await cleanUp();
    } catch (err) {
      failures.push("cleaning up");
      console.error(err.message);
    }
    await db.$disconnect();
  }
  if (failures.length) console.error(`${prefix}: ${failures.length} failed: ${failures.join("; ")}`);
  // The queue clients keep trying to reach Redis, so the process is ended here.
  process.exit(failures.length ? 1 : 0);
}

/**
 * - `self`: the check's own file, which is started again as a child with a clean environment (`env` is added).
 * - `service`: its folder in services/. It must be built.
 * - `routes`: [route, request(it, own), what A gets for B's ids, what B gets for its own]. Each request
 *   of A's also names B's organisation in the query and in headers. Whatever the status is, the answer
 *   is searched for B's data and B's rows are compared. Changes that another case needs come last.
 * - `elsewhere`: routes that aren't called, and why. `noSession`: routes that know their caller otherwise.
 * - `middlewareOn`: { path: number } of handlers on a path that aren't routes. They may only refuse, or pass on.
 *   Handlers without a path aren't noticed.
 * - `asksForInternalToken`: the service itself checks the token of its internal routes. For the others the
 *   bundles do it in production (CAL-082).
 * - `seed`: one customer's rows; returns the ids for `it`. `prepare`: rows that need both customers.
 * - `cleanUpFirst`: removes rows that name no organisation themselves.
 * - `unmarked`: GET routes whose answer holds nothing that names the customer.
 * - `vendorAnswer(url, init)`: the stand-in's answer, or nothing for a host that must not be called.
 *   `sentFor(b)`: what must be in something sent for B, if naming B isn't enough.
 * - `cases`: further cases, run before the requests. One that only asks as A ends with `assertUntouched`;
 *   what it doesn't check itself is taken as the new start.
 */
export async function runIsolationCheck(options) {
  assertLocalDatabase(options.prefix);
  if (process.env.ISOLATION_CHECK_CHILD === "1") await child(options);
  else parent(options);
}

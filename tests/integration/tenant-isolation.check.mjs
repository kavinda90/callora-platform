// CAL-002 real-database check: one customer can't read, change or link another
// customer's CRM data. Calls every signed-in route of the built crm-service app
// against a migrated Postgres, first as customer A with B's ids, then the same
// request as B, so that a refusal can't pass because the request was wrong.
//
// A route that is missing from ROUTES fails the check: add it with its case.
//
// Run by the `migrations` job in .github/workflows/ci.yml, after shared (with the
// generated client copied to shared/dist/prisma/generated) and crm-service are built:
//
//   DATABASE_URL=postgresql://...@localhost:5432/... \
//     node tests/integration/tenant-isolation.check.mjs
//
// The name does not match tests/**/*.test.ts, so `npm run test:all` skips it.
// It never skips: without a local DATABASE_URL it exits 1. It removes its rows.
// Deleting a whole organisation is covered by org-deletion.check.mjs.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { inspect, isDeepStrictEqual } from "node:util";

const require = createRequire(import.meta.url);
// Nothing here may leave this machine.
const guard = require("../_setup/network-guard.cjs");

const PREFIX = "tenant-isolation check";
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const CHILD_TIMEOUT_MS = 100_000;
const SELF = fileURLToPath(import.meta.url);

function refuse(reason) {
  console.error(`${PREFIX}: FAILED: ${reason}`);
  process.exit(1);
}

// Checked before anything is loaded: the Prisma client reads env files on load.
function assertLocalDatabase() {
  const raw = process.env.DATABASE_URL;
  if (!raw) refuse("DATABASE_URL is not set");
  let url;
  try {
    url = new URL(raw);
  } catch {
    refuse("DATABASE_URL is not a URL");
  }
  // A `host` query parameter overrides the host in the authority part.
  if (!LOCAL_HOSTS.has(url.hostname) || url.searchParams.has("host")) {
    refuse("DATABASE_URL must point at localhost; this check writes and deletes rows");
  }
}

function parent() {
  assertLocalDatabase();
  const hex = () => randomBytes(24).toString("hex");
  const child = spawnSync(process.execPath, [SELF], {
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      DATABASE_URL: process.env.DATABASE_URL,
      CAL002_CHECK_CHILD: "1",
      NODE_ENV: "test",
      LOG_LEVEL: "silent",
      NEXTAUTH_SECRET: hex(),
      SECRETS_BACKEND: "env",
      GHL_CLIENT_ID: "fake-client",
      GHL_CLIENT_SECRET: hex(),
      // Nothing listens there: no Redis is used, and none that happens to run is touched.
      REDIS_URL: "redis://127.0.0.1:1",
    },
    stdio: "inherit",
    timeout: CHILD_TIMEOUT_MS,
    killSignal: "SIGKILL",
  });
  if (child.error?.code === "ETIMEDOUT") refuse(`not finished within ${CHILD_TIMEOUT_MS / 1000}s`);
  if (child.status !== 0) refuse(`exit status ${child.status ?? child.signal}`);
  console.log(`${PREFIX}: PASSED`);
}

// =====================================================================
// Cases. `as` is whoever asks; `it` holds the ids that the request names.
// =====================================================================

/**
 * [route, request(it), what A gets for B's ids, what B gets]. A `list` returns only
 * the caller's own rows, so A gets 200 too. Every answer to A is searched for B's data,
 * and B's rows are compared, whatever the status is.
 *
 * Deletes and changes that another case depends on come last.
 */
const NOT_FOUND = 404;
const ROUTES = [
  // Lists, also when they are filtered by B's ids.
  ["GET /api/contacts", () => ({}), 200, 200],
  ["GET /api/contacts", (it) => ({ query: { search: it.word } }), 200, 200],
  ["GET /api/notes", (it) => ({ query: { contactId: it.contact } }), 200, 200],
  ["GET /api/notes", (it) => ({ query: { leadId: it.lead } }), 200, 200],
  ["GET /api/tasks", (it) => ({ query: { contactId: it.contact } }), 200, 200],
  ["GET /api/tasks", (it) => ({ query: { leadId: it.lead } }), 200, 200],
  ["GET /api/deals", (it) => ({ query: { contactId: it.contact } }), 200, 200],
  ["GET /api/webhooks", () => ({}), 200, 200],
  ["GET /api/webhooks/zapier/trigger-url", () => ({}), 200, 200],
  ["GET /api/privacy/status", () => ({}), 200, 200],
  ["GET /api/privacy/export", () => ({}), 200, 200],
  ["GET /api/ghl/connection", () => ({}), 200, 200],
  ["GET /api/ghl/sync-events", () => ({}), 200, 200],
  ["GET /api/ghl/calendars", () => ({}), 200, 200],
  ["GET /api/ghl/pipelines", () => ({}), 200, 200],
  ["GET /api/ghl/custom-fields", () => ({}), 200, 200],

  // One row, by id.
  ["GET /api/contacts/:id", (it) => ({ params: { id: it.contact } }), NOT_FOUND, 200],
  ["GET /api/deals/:id", (it) => ({ params: { id: it.deal } }), NOT_FOUND, 200],
  ["GET /api/webhooks/:id", (it) => ({ params: { id: it.webhook } }), NOT_FOUND, 200],
  ["GET /api/webhooks/:id/deliveries", (it) => ({ params: { id: it.webhook } }), NOT_FOUND, 200],

  // A's own contact, to which rows of B's point.
  ["GET /api/contacts/:id", (_it, own) => ({ params: { id: own.contact } }), 200, 200],

  // New rows that link to B's.
  ["POST /api/contacts", (it) => ({ body: { businessName: "New", phone: it.newPhone } }), 201, 201],
  ["POST /api/notes", (it) => ({ body: { content: "New", contactId: it.contact } }), NOT_FOUND, 201],
  ["POST /api/notes", (it) => ({ body: { content: "New", leadId: it.lead } }), NOT_FOUND, 201],
  ["POST /api/tasks", (it) => ({ body: { title: "New", contactId: it.contact } }), NOT_FOUND, 201],
  ["POST /api/tasks", (it) => ({ body: { title: "New", leadId: it.lead } }), NOT_FOUND, 201],
  ["POST /api/tasks", (it) => ({ body: { title: "New", assignedToId: it.user } }), NOT_FOUND, 201],
  ["POST /api/deals", (it) => ({ body: { title: "New", contactId: it.contact } }), NOT_FOUND, 201],
  ["POST /api/deals", (it, own) => ({ body: { title: "New", contactId: own.contact, assignedToId: it.user } }), NOT_FOUND, 201],
  ["PATCH /api/tasks/:id", (it, own) => ({ params: { id: own.task }, body: { assignedToId: it.user } }), NOT_FOUND, 200],
  ["PATCH /api/deals/:id", (it, own) => ({ params: { id: own.deal }, body: { assignedToId: it.user } }), NOT_FOUND, 200],
  ["POST /api/webhooks", () => ({ body: { url: "https://hook.example.test/new", events: ["DEAL_WON"] } }), 201, 201],

  // Changes. These routes answer 200 and change nothing.
  ["PATCH /api/contacts/:id", (it) => ({ params: { id: it.contact }, body: { businessName: "Changed" } }), 200, 200],
  ["PATCH /api/notes/:id", (it) => ({ params: { id: it.note }, body: { content: "Changed" } }), 200, 200],
  ["PATCH /api/tasks/:id/complete", (it) => ({ params: { id: it.task } }), 200, 200],
  ["PATCH /api/tasks/:id", (it) => ({ params: { id: it.task }, body: { title: "Changed" } }), NOT_FOUND, 200],
  ["PATCH /api/deals/:id", (it) => ({ params: { id: it.deal }, body: { title: "Changed", stage: "WON" } }), NOT_FOUND, 200],
  ["PATCH /api/webhooks/:id", (it) => ({ params: { id: it.webhook }, body: { url: "https://hook.example.test/changed" } }), NOT_FOUND, 200],
  ["POST /api/webhooks/:id/regenerate-secret", (it) => ({ params: { id: it.webhook } }), NOT_FOUND, 200],
  // 503 is past the ownership check: there is no queue here.
  ["POST /api/webhooks/:id/test", (it) => ({ params: { id: it.webhook } }), NOT_FOUND, 503],
  ["POST /api/webhooks/:id/deliveries/:deliveryId/redeliver", (it) => ({ params: { id: it.webhook, deliveryId: it.delivery } }), NOT_FOUND, 503],
  // A's own webhook with B's delivery.
  ["POST /api/webhooks/:id/deliveries/:deliveryId/redeliver", (it, own) => ({ params: { id: own.webhook, deliveryId: it.delivery } }), NOT_FOUND, 503],

  // Zapier: the caller is known by its own token, not by a session.
  ["DELETE /api/webhooks/zapier/unsubscribe", (it, own) => ({ query: { token: own.zapier, webhookId: it.webhook2 } }), NOT_FOUND, 200],
  ["POST /api/webhooks/zapier/subscribe", (_it, own) => ({ query: { token: own.zapier, url: "https://hook.example.test/zap", event: "DEAL_WON" } }), 201, 201],

  // GoHighLevel, answered by a stand-in. The caller's own connection is always used.
  ["POST /api/ghl/connect", () => ({}), 200, 200],
  ["PATCH /api/ghl/connection", () => ({ body: { defaultCalendarId: "cal" } }), 200, 200],
  ["PUT /api/ghl/field-map", () => ({ body: { contactFields: { field: "contact.tags" } } }), 200, 200],
  ["POST /api/ghl/sync/custom-fields/:contactId", (it) => ({ params: { contactId: it.contact } }), 200, 200],
  ["POST /api/ghl/sync/contacts/:ghlId", () => ({ params: { ghlId: "someone" } }), 200, 200],
  ["POST /api/ghl/bulk-import", () => ({ body: { maxPages: 1 } }), 200, 200],

  // Deletes. The first four answer 200 and delete nothing of B's.
  ["DELETE /api/notes/:id", (it) => ({ params: { id: it.note } }), 200, 200],
  ["DELETE /api/tasks/:id", (it) => ({ params: { id: it.task } }), 200, 200],
  ["DELETE /api/deals/:id", (it) => ({ params: { id: it.deal } }), 200, 200],
  ["DELETE /api/contacts/:id", (it) => ({ params: { id: it.spareContact } }), 200, 200],
  ["DELETE /api/webhooks/:id", (it) => ({ params: { id: it.webhook } }), NOT_FOUND, 204],
  ["DELETE /api/ghl/connection", () => ({}), 204, 204],
];

/** Not called here, and why. */
const ELSEWHERE = {
  "GET /health": "no data",
  "DELETE /api/privacy/delete": "org-deletion.check.mjs",
  "GET /api/ghl-oauth/callback": "no session: a signed state names the organisation (oauthCallbackXss.test.ts)",
  "POST /api/ghl-webhook": "no session: a signature (ghlWebhook.test.ts)",
  "POST /internal/ghl/push/call-log": "internal: the caller names the organisation",
  "POST /internal/ghl/push/booking": "internal: the caller names the organisation",
};

/** Every route of an Express 4 app, as "METHOD /path". */
function routesOf(app) {
  const found = new Set();
  const visit = (stack, prefix) => {
    for (const layer of stack) {
      if (layer.route) {
        const path = (prefix + layer.route.path).replace(/\/+$/, "") || "/";
        for (const method of Object.keys(layer.route.methods)) found.add(`${method.toUpperCase()} ${path}`);
      } else if (layer.name === "router") {
        // "^\/api\/contacts\/?(?=\/|$)" → "/api/contacts"
        const mount = layer.regexp.fast_slash
          ? ""
          : layer.regexp.source.replace("\\/?(?=\\/|$)", "").replace(/^\^/, "").replace(/\\\//g, "/").replace(/\\-/g, "-");
        assert.match(mount, /^[\w/-]*$/, `can't read the mount path of a router: ${layer.regexp}`);
        visit(layer.handle.stack, prefix + mount);
      }
    }
  };
  visit(app._router.stack, "");
  return found;
}

// =====================================================================

/** The queue client logs every failed Redis connection; that would bury a failure. */
function muteRedisNoise() {
  for (const method of ["error", "warn", "log"]) {
    const print = console[method].bind(console);
    console[method] = (...args) => {
      if (!/ECONNREFUSED/.test(inspect(args))) print(...args);
    };
  }
}

async function child() {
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

  // GoHighLevel's stand-in. Anything else that isn't local is stopped by the guard.
  const vendor = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    if (LOCAL_HOSTS.has(url.hostname)) return realFetch(input, init);
    assert.match(url.hostname, /leadconnectorhq\.com$/, "an unexpected vendor");
    const sent = `${init?.method ?? "GET"} ${url.pathname}${url.search} ${JSON.stringify(init?.headers)} ${init?.body ?? ""}`;
    vendor.push(sent);
    const empty = { calendars: [], pipelines: [], customFields: [], contacts: [] };
    return new Response(JSON.stringify(empty), { status: 200, headers: { "content-type": "application/json" } });
  };

  /** Both customers have the same rows. Every value of B's names B, to be found in an answer. */
  async function seed(side) {
    const organizationId = org[side];
    const mark = `${run}only${side}`;
    const id = (what) => `${mark}-${what}`;
    const digits = side === "a" ? "1" : "2";
    await db.organization.create({
      data: { id: organizationId, name: `${mark} name`, status: "ACTIVE", zapierTriggerToken: id("zapier") },
    });
    await db.user.create({
      data: { id: id("user"), email: `${mark}@example.test`, password: "x", name: `${mark} user`, role: "ADMIN", organizationId, emailVerified: true },
    });
    await db.campaign.create({ data: { id: id("campaign"), name: mark, organizationId } });
    for (const [n, what] of ["contact", "spare"].entries()) {
      await db.contact.create({
        data: { id: id(what), businessName: `${mark} ${what}`, phone: `+1415555${digits}00${n}`, organizationId, ghlContactId: id(`ghl-${what}`), tags: [mark] },
      });
    }
    await db.lead.create({
      data: { id: id("lead"), businessName: mark, phone: `+1415555${digits}010`, organizationId, campaignId: id("campaign"), contactId: id("contact") },
    });
    const links = { organizationId, contactId: id("contact") };
    await db.note.create({ data: { id: id("note"), content: mark, authorId: id("user"), leadId: id("lead"), ...links } });
    await db.task.create({ data: { id: id("task"), title: mark, assignedToId: id("user"), leadId: id("lead"), ...links } });
    await db.deal.create({ data: { id: id("deal"), title: mark, assignedToId: id("user"), ...links } });
    for (const what of ["webhook", "webhook2"]) {
      await db.tenantWebhook.create({
        data: { id: id(what), organizationId, url: `https://hook.example.test/${mark}`, events: ["DEAL_WON"], secret: id("secret") },
      });
    }
    await db.webhookDelivery.create({
      data: { id: id("delivery"), webhookId: id("webhook"), organizationId, event: "DEAL_WON", payload: { mark }, status: "FAILED" },
    });
    await db.ghlConnection.create({
      data: {
        id: id("ghl"), organizationId, ghlLocationId: id("location"), accessToken: id("token"), refreshToken: id("refresh"),
        tokenExpiresAt: new Date(Date.now() + 864e5), fieldMapJson: { contactFields: { field: "contact.tags" }, mark },
      },
    });
    await db.ghlSyncEvent.create({ data: { organizationId, direction: "INBOUND", eventType: mark } });
    return {
      mark,
      token: signTenantAccessToken({ userId: id("user"), organizationId, email: `${mark}@example.test`, role: "ADMIN", tokenVersion: 0 }),
      ids: {
        word: mark, contact: id("contact"), spareContact: id("spare"), lead: id("lead"), user: id("user"), note: id("note"),
        task: id("task"), deal: id("deal"), webhook: id("webhook"), webhook2: id("webhook2"), delivery: id("delivery"),
        zapier: id("zapier"), newPhone: `+1415555${digits}099`,
      },
    };
  }

  const tenantModels = Prisma.dmmf.datamodel.models.filter((m) => m.fields.some((f) => f.name === "organizationId"));
  const delegate = (name) => db[name[0].toLowerCase() + name.slice(1)];
  /** All rows of one customer, in every table. */
  async function rowsOf(organizationId) {
    const rows = { Organization: await db.organization.findMany({ where: { id: organizationId } }) };
    await Promise.all(
      tenantModels.map(async (m) => {
        rows[m.name] = (await delegate(m.name).findMany({ where: { organizationId } })).sort((x, y) =>
          JSON.stringify(x) < JSON.stringify(y) ? -1 : 1,
        );
      }),
    );
    return rows;
  }
  const changed = (before, after) => Object.keys(before).filter((name) => !isDeepStrictEqual(before[name], after[name]));

  async function cleanUp() {
    const where = { organizationId: { in: Object.values(org) } };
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
    const { createApp } = require("../../services/crm-service/dist/app.js");
    const app = createApp();
    server = app.listen(0, "127.0.0.1");
    await new Promise((done) => server.once("listening", done));
    const base = `http://127.0.0.1:${server.address().port}`;

    const actual = routesOf(app);
    const listed = new Set([...ROUTES.map(([route]) => route), ...Object.keys(ELSEWHERE)]);
    await check("every route of crm-service has a case", () => {
      assert.ok(actual.size > 40, `only ${actual.size} routes found`);
      assert.deepEqual([...actual].filter((r) => !listed.has(r)), [], "routes without a case in ROUTES");
      assert.deepEqual([...listed].filter((r) => !actual.has(r)), [], "cases for routes that don't exist");
    });

    // B first: a lookup without its filter usually finds the oldest row, and must not find A's own.
    const b = await seed("b");
    const a = await seed("a");
    // Rows of B's that already point at A's contact, from before links were checked (CAL-103).
    const stray = { organizationId: org.b, contactId: a.ids.contact };
    await db.lead.create({ data: { businessName: b.mark, phone: "+14155552020", campaignId: `${b.mark}-campaign`, ...stray } });
    await db.note.create({ data: { content: b.mark, authorId: b.ids.user, ...stray } });
    await db.task.create({ data: { title: b.mark, ...stray } });
    await db.deal.create({ data: { title: b.mark, ...stray } });

    async function send(caller, route, { params = {}, query = {}, body } = {}, headers = {}) {
      const [method, path] = route.split(" ");
      const url = new URL(base + path.replace(/:(\w+)/g, (_m, name) => encodeURIComponent(params[name])));
      for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
      const res = await realFetch(url, {
        method,
        headers: {
          ...(caller && { authorization: `Bearer ${caller}` }),
          ...(body !== undefined && { "content-type": "application/json" }),
          ...headers,
        },
        ...(body !== undefined && { body: JSON.stringify(body) }),
      });
      return { status: res.status, text: await res.text() };
    }
    /** Work that a route leaves running after its answer. */
    const settle = () => new Promise((done) => setTimeout(done, 40));

    const before = await rowsOf(org.b);
    assert.ok(Object.values(before).flat().length >= 14, "customer B has rows to protect");

    /** After a request of A's: B's rows are as before, and nothing of B's was given to A. */
    async function assertUntouched(answer, asked) {
      await settle();
      assert.deepEqual(changed(before, await rowsOf(org.b)), [], "tables in which customer B's rows changed");
      const ofB = (text) => text.includes(b.mark) || text.includes(org.b);
      assert.ok(!ofB(answer), `customer B's data is in the answer to ${asked}`);
      assert.ok(!ofB(JSON.stringify(await rowsOf(org.a))), "a row of customer A's names B or its data");
      assert.ok(!vendor.some(ofB), "B's data or token was sent to GoHighLevel for A");
      vendor.length = 0;
    }

    // The other way round: A's own rows that already point at B's (CAL-120). Removed again before the requests below.
    await check("A's rows with an old link to B's: B's contact, user and lead stay hidden", async () => {
      const own = { organizationId: org.a, businessName: "Old", phone: "+14155552021" };
      const links = { organizationId: org.a, contactId: b.ids.contact, assignedToId: b.ids.user, title: "Old" };
      const lead = await db.lead.create({ data: { ...own, campaignId: `${a.mark}-campaign`, contactId: b.ids.contact } });
      const task = await db.task.create({ data: links });
      const deal = await db.deal.create({ data: links });
      const call = (leadId) => db.callLog.create({ data: { leadId, duration: 60, status: "COMPLETED", summary: "Old" } });
      const booking = (contactId) =>
        db.calendarBooking.create({ data: { organizationId: org.a, contactId, startAt: new Date(), endAt: new Date(Date.now() + 36e5) } });
      const [oldCall, ownCall] = [await call(lead.id), await call(a.ids.lead)];
      const [oldBooking, ownBooking] = [await booking(b.ids.contact), await booking(a.ids.contact)];
      // The newest lead that points at A's contact is one of B's.
      await db.lead.updateMany({ where: { organizationId: org.b, contactId: a.ids.contact }, data: { industry: b.mark } });
      const connection = await db.ghlConnection.findUnique({ where: { organizationId: org.a } });
      await db.ghlConnection.update({
        where: { organizationId: org.a },
        data: { fieldMapJson: { contactFields: { f1: "lead.industry", f2: "contact.tags" }, defaultPipelineId: "pipe", stageMap: { WON: "won" }, defaultCalendarId: "cal" } },
      });
      const hidden = (row) => assert.deepEqual([row.contact ?? null, row.assignedTo], [null, null]);
      const get = async (route, request) => JSON.parse((await send(a.token, route, request)).text);
      try {
        hidden(await get("GET /api/deals/:id", { params: { id: deal.id } }));
        hidden((await get("GET /api/deals")).find((d) => d.id === deal.id));
        hidden((await get("GET /api/tasks")).find((t) => t.id === task.id));
        // Its own links are still shown.
        const mine = (await get("GET /api/deals")).find((d) => d.id === a.ids.deal);
        assert.deepEqual([mine.contact.id, mine.assignedTo.id], [a.ids.contact, a.ids.user]);

        vendor.length = 0;
        assert.equal((await send(a.token, "PATCH /api/deals/:id", { params: { id: deal.id }, body: { stage: "WON" } })).status, 200);
        assert.equal((await send(a.token, "POST /api/notes", { body: { content: "Old", leadId: lead.id } })).status, 201);
        await settle();
        assert.deepEqual(vendor, [], "sent to a contact of B's");
        assert.equal((await send(a.token, "POST /api/ghl/sync/custom-fields/:contactId", { params: { contactId: a.ids.contact } })).status, 200);
        await settle();
        assert.ok(vendor.some((sent) => sent.includes(a.mark)), "A's own tags weren't sent, so the next line proves nothing");
        assert.ok(!vendor.some((sent) => sent.includes(b.mark)), "a lead of B's was sent to A's GoHighLevel");

        // What calling-service and campaign-service ask for after a call. These go on after the answer.
        const push = async (what, body) => {
          vendor.length = 0;
          assert.equal((await send(null, `POST /internal/ghl/push/${what}`, { body: { organizationId: org.a, ...body } })).status, 202);
          for (let seen = -1; seen !== vendor.length; ) {
            seen = vendor.length;
            await new Promise((done) => setTimeout(done, 150));
          }
          return vendor.join("\n");
        };
        const ghlContact = `${a.mark}-ghl-contact`;
        const summary = await push("call-log", { callLogId: ownCall.id });
        assert.ok(summary.includes(`${ghlContact}/notes`), "A's own call wasn't sent, so the next one proves nothing");
        assert.ok(summary.includes('"f2"'), "the custom fields weren't sent after a call");
        assert.ok((await push("booking", { bookingId: ownBooking.id })).includes(ghlContact), "A's own booking wasn't sent");
        assert.equal(await push("call-log", { callLogId: oldCall.id }), "", "a call was sent to a contact of B's");
        assert.equal(await push("booking", { bookingId: oldBooking.id }), "", "a booking was sent to a contact of B's");
      } finally {
        vendor.length = 0;
        await db.note.deleteMany({ where: { leadId: lead.id } });
        await db.callLog.deleteMany({ where: { id: { in: [oldCall.id, ownCall.id] } } });
        await db.calendarBooking.deleteMany({ where: { id: { in: [oldBooking.id, ownBooking.id] } } });
        await db.task.delete({ where: { id: task.id } });
        await db.deal.delete({ where: { id: deal.id } });
        await db.lead.delete({ where: { id: lead.id } });
        await db.ghlConnection.update({ where: { organizationId: org.a }, data: { fieldMapJson: connection.fieldMapJson } });
        Object.assign(before, await rowsOf(org.b));
      }
    });

    for (const [n, [route, request, expected]] of ROUTES.entries()) {
      await check(`A with B's ids: ${route} (${n + 1})`, async () => {
        const { status, text } = await send(a.token, route, request(b.ids, a.ids));
        assert.equal(status, expected, text.slice(0, 200));
        await assertUntouched(text, route);
      });
    }

    // A names B as its organisation in every place a route might look.
    for (const [route, body] of [
      ["POST /api/contacts", { businessName: "Injected", phone: "+14155553001" }],
      ["POST /api/notes", { content: "Injected" }],
      ["POST /api/tasks", { title: "Injected" }],
      ["POST /api/deals", { title: "Injected", contactId: a.ids.contact }],
      ["POST /api/webhooks", { url: "https://hook.example.test/injected", events: ["DEAL_WON"] }],
    ]) {
      await check(`A names B's organisation: ${route}`, async () => {
        const { status, text } = await send(
          a.token, route, { body: { ...body, organizationId: org.b, organization: { connect: { id: org.b } } }, query: { organizationId: org.b } },
          { "x-organization-id": org.b, "x-org-id": org.b },
        );
        assert.ok(status === 201 || status === 400, `${status} ${text.slice(0, 200)}`);
        await assertUntouched(text, route);
      });
    }

    await check("A's user in a token that names B: 401", async () => {
      const token = signTenantAccessToken({ userId: a.ids.user, organizationId: org.b, email: "x", role: "ADMIN", tokenVersion: 0 });
      const { status, text } = await send(token, "GET /api/contacts");
      assert.equal(status, 401, text.slice(0, 200));
      await assertUntouched(text, "GET /api/contacts");
    });

    await check("nobody signed in: 401 on every route with a session", async () => {
      for (const route of new Set(ROUTES.map(([r]) => r).filter((r) => !r.includes("/zapier/subscribe") && !r.includes("/zapier/unsubscribe")))) {
        const params = { id: b.ids.contact, contactId: b.ids.contact, ghlId: "x", deliveryId: "x" };
        assert.equal((await send(null, route, { params })).status, 401, route);
      }
      await assertUntouched("", "requests without a session");
    });

    // The same requests as B. Without this, a wrong id or body would look like a refusal.
    for (const [n, [route, request, , expected]] of ROUTES.entries()) {
      await check(`B with its own ids: ${route} (${n + 1})`, async () => {
        const { status, text } = await send(b.token, route, request(b.ids, b.ids));
        assert.equal(status, expected, text.slice(0, 200));
        if (route.startsWith("GET ") && !/calendars|pipelines|custom-fields/.test(route)) {
          assert.ok(text.includes(b.mark), "B doesn't see its own data, so A's answer proves nothing");
        }
        await settle();
      });
    }
    await check("GoHighLevel was asked with B's token for B", () =>
      assert.ok(vendor.some((sent) => sent.includes(`${b.mark}-token`)), "the stand-in never saw B's token"));
    const blocked = guard.take();
    assert.deepEqual(blocked, [], "connections that would have left this machine");
    console.log(`${PREFIX}: ${ROUTES.length} requests on ${listed.size - Object.keys(ELSEWHERE).length} routes`);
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
  if (failures.length) console.error(`${PREFIX}: ${failures.length} failed: ${failures.join("; ")}`);
  // The queue clients keep trying to reach Redis, so the process is ended here.
  process.exit(failures.length ? 1 : 0);
}

if (process.env.CAL002_CHECK_CHILD === "1") await child();
else parent();

// CAL-249 real-database check: one customer can't read or change another customer's
// call settings, numbers, demo calls or do-not-call and suppression lists. Calls every
// signed-in route of the built calling-service app; how it works is in _isolation.mjs.
//
//   DATABASE_URL=postgresql://...@localhost:5432/... \
//     node tests/integration/calling-isolation.check.mjs
//
// Run by the `migrations` job in .github/workflows/ci.yml. It dials nobody and asks no
// vendor: any request that leaves this machine fails it.

import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { NOT_FOUND, runIsolationCheck } from "./_isolation.mjs";

const C = "/api/call-config";
const byId = (key, body) => (it) => ({ params: { id: it[key] }, ...(body && { body }) });
const list = (path, query = () => ({})) => [`GET ${path}`, (it) => ({ query: query(it) }), 200, 200];
const patch = (path, key, body) => [`PATCH ${C}/${path}/:id`, byId(key, body), NOT_FOUND, 200];
/** An own row can't be given to another organisation. */
const keep = (path, key, body) => [`PATCH ${C}/${path}/:id`, (it, own) => ({ params: { id: own[key] }, body: { ...body, organizationId: it.org } }), 200, 200];
const remove = (path, key) => [`DELETE ${path}/:id`, byId(key), NOT_FOUND, 204];

const RULE = { weekday: 2, startTime: "09:00", endTime: "10:00" };
const ITEM = { sku: "new", name: "New", priceCents: 1 };
const PROMPT = { name: "New", body: "A prompt that is long enough." };
const number = (vapiPhoneNumberId) => ({ vapiPhoneNumberId, e164: "+14155553100", areaCode: "415" });
const csv = (it) => {
  const body = new FormData();
  body.append("file", new Blob([`phone,reason\n${it.newPhone},x\n`], { type: "text/csv" }), "numbers.csv");
  return { body };
};

const ROUTES = [
  ["GET /api/vapi/sync", () => ({}), 200, 200],
  ["POST /api/vapi/sync", () => ({ body: {} }), 200, 200],
  list("/api/demo/history"),
  ["GET /api/demo/call/:id", byId("demo"), NOT_FOUND, 200],
  list("/api/compliance/dnc"),
  list("/api/compliance/dnc", (it) => ({ cursor: it.dnc2 })),
  ["GET /api/compliance/dnc", (_it, own) => ({ query: { cursor: own.dnc2 } }), 200, 200],
  list("/api/compliance/suppressions"),
  list("/api/compliance/suppressions", (it) => ({ cursor: it.suppression2 })),
  ["GET /api/compliance/suppressions", (_it, own) => ({ query: { cursor: own.suppression2 } }), 200, 200],
  list(`${C}/availability`),
  list(`${C}/pricing`),
  list(`${C}/escalation`),
  list(`${C}/bookings`),
  list(`${C}/ai-opt-outs`),
  [`GET ${C}/number`, () => ({}), 200, 200],
  list(`${C}/tool-events`),
  list(`${C}/tool-events`, () => ({ tool: "lookup" })),
  list(`${C}/prompts`),
  [`GET ${C}/prompts/:id/trials`, byId("prompt"), NOT_FOUND, 200],
  list(`${C}/shadow-runs`),
  [`GET ${C}/shadow-runs/:id`, byId("shadowRun"), NOT_FOUND, 200],
  list(`${C}/calendar/connections`),
  list(`${C}/local-presence`),
  [`GET ${C}/local-presence/:id/reputation`, byId("number"), NOT_FOUND, 200],
  list(`${C}/signals`),
  list(`${C}/signals`, (it) => ({ kind: "OBJECTION", callLogId: it.call })),
  // Switched off for everyone (D-016). When it is switched on, this fails and needs real cases.
  [`GET ${C}/transcript-search`, () => ({ query: { q: "x" } }), 409, 409],
  [`POST ${C}/transcript-search/reindex/:callLogId`, (it) => ({ params: { callLogId: it.call } }), 409, 409],

  // The same press of the button again. A gets no call and doesn't learn that the id is taken.
  ["POST /api/demo/call", (it) => ({ body: { id: it.demo, name: "New", phone: it.demoPhone } }), 400, 202],
  ["POST /api/compliance/dnc", (it) => ({ body: { phone: it.newPhone, organizationId: it.org } }), 201, 201],
  ["POST /api/compliance/dnc/import", csv, 200, 200],
  [`POST ${C}/availability`, (it) => ({ body: { ...RULE, organizationId: it.org } }), 201, 201],
  patch("availability", "rule", RULE),
  keep("availability", "rule", RULE),
  [`POST ${C}/pricing`, (it) => ({ body: { ...ITEM, organizationId: it.org } }), 201, 201],
  patch("pricing", "item", { priceCents: 2 }),
  keep("pricing", "item", { priceCents: 3 }),
  [`POST ${C}/escalation`, (it) => ({ body: { phoneE164: "+14155553101", organizationId: it.org } }), 201, 201],
  patch("escalation", "escalation", { priority: 1 }),
  keep("escalation", "escalation", { priority: 2 }),
  [`POST ${C}/prompts`, (it) => ({ body: { ...PROMPT, organizationId: it.org } }), 201, 201],
  patch("prompts", "prompt", PROMPT),
  keep("prompts", "prompt", PROMPT),
  // 429 is past the ownership check: no plan, so nothing is asked of Gemini.
  [`POST ${C}/shadow-runs`, (it) => ({ body: { variantId: it.prompt } }), NOT_FOUND, 429],
  [`POST ${C}/calendar/connect`, () => ({ body: { provider: "GOOGLE" } }), 200, 200],

  // A number of B's in any of our records can't be registered by A.
  [`POST ${C}/local-presence`, (it) => ({ body: number(it.vapiPresence) }), NOT_FOUND, 409],
  [`POST ${C}/local-presence`, (it) => ({ body: number(it.vapiPresence.toUpperCase()) }), NOT_FOUND, 409],
  [`POST ${C}/local-presence`, (it) => ({ body: number(it.vapiOrg) }), NOT_FOUND, 201],
  [`POST ${C}/local-presence`, (it) => ({ body: number(it.vapiPool) }), NOT_FOUND, 201],
  [`POST ${C}/local-presence`, (it) => ({ body: number(it.vapiProvisioned) }), NOT_FOUND, 201],
  [`POST ${C}/local-presence`, (it, own) => ({ body: { ...number(own.vapiNew), organizationId: it.org } }), 201, 201],
  patch("local-presence", "number", { state: "CA" }),
  keep("local-presence", "number", { state: "NY" }),
  [`PATCH ${C}/local-presence/:id`, (it, own) => ({ params: { id: own.number }, body: { vapiPhoneNumberId: it.vapiPresence } }), NOT_FOUND, 200],
  [`POST ${C}/local-presence/:id/quarantine`, byId("number", {}), NOT_FOUND, 200],
  [`POST ${C}/local-presence/:id/release-quarantine`, byId("number", {}), NOT_FOUND, 200],

  [`POST ${C}/ai-opt-outs/:leadId/undo`, (it) => ({ params: { leadId: it.aiMarked } }), NOT_FOUND, 200],

  remove("/api/compliance/dnc", "dnc"),
  remove("/api/compliance/suppressions", "suppression"),
  remove(`${C}/availability`, "rule"),
  remove(`${C}/pricing`, "item"),
  remove(`${C}/escalation`, "escalation"),
  remove(`${C}/prompts`, "prompt"),
  remove(`${C}/calendar/connections`, "calendar"),
  remove(`${C}/local-presence`, "number"),
];

const INTERNAL = "internal: the caller names the organisation";
const ELSEWHERE = {
  "GET /health": "no data",
  "POST /api/vapi/webhook": "no session: a signature (vapiWebhook.test.ts)",
  "GET /api/calendar-oauth/callback": "no session: a signed state names the organisation (oauthCallbackXss.test.ts)",
  "POST /internal/numbers/provision": INTERNAL,
  "POST /internal/numbers/release": INTERNAL,
  "POST /internal/numbers/pool": "internal: no organisation",
  "POST /internal/numbers/pool/:id/rotate": "internal: no organisation",
  "POST /internal/call": INTERNAL,
  "POST /internal/outreach-call": INTERNAL,
};

async function seed({ db, organizationId, mark, id, phone }) {
  const own = { organizationId };
  const demo = randomUUID();
  await db.organization.update({ where: { id: organizationId }, data: { vapiPhoneNumberId: id("vapi-org") } });
  await db.orgVapiNumber.create({ data: { ...own, vapiPhoneNumberId: id("vapi-pool"), e164: phone(70), status: "ACTIVE", monthlyCostCents: 1, provisionedAt: new Date() } });
  await db.tenantProvisioning.create({ data: { ...own, vapiPhoneNumberId: id("vapi-provisioned") } });
  await db.campaign.create({ data: { id: id("demo-campaign"), name: "__DEMO__", organizationId } });
  await db.lead.create({ data: { id: demo, businessName: mark, phone: phone(10), organizationId, campaignId: id("demo-campaign") } });
  await db.callLog.create({ data: { id: id("call"), leadId: demo, duration: 60, status: "COMPLETED", summary: mark, transcript: mark } });
  // Marked do-not-call by the AI alone (CAL-299).
  await db.campaign.create({ data: { id: id("ai-campaign"), name: mark, organizationId } });
  await db.lead.create({
    data: {
      id: id("ai-marked"), businessName: mark, phone: phone(11), organizationId, campaignId: id("ai-campaign"),
      doNotCall: true, doNotCallReason: "hard_stop:ai_opt_out", doNotCallAt: new Date(Date.now() - 2 * 36e5), status: "DO_NOT_CALL",
      calls: { create: [{ id: id("ai-call"), duration: 9, status: "COMPLETED", transcript: `AI: Hello\nUser: ${mark}` }] },
    },
  });
  for (const [n, nr] of ["", "2"].entries()) {
    const createdAt = new Date(Date.now() - (2 - n) * 36e5);
    await db.dNCEntry.create({ data: { ...own, id: id(`dnc${nr}`), phoneHash: id(`hash${nr}`), source: "TENANT_UPLOAD", reason: mark, createdAt } });
    await db.emailSuppression.create({ data: { ...own, id: id(`suppression${nr}`), email: `${mark}${nr}@example.test`, reason: "MANUAL", createdAt } });
  }
  await db.availabilityRule.create({ data: { ...own, ...RULE, id: id("rule") } });
  await db.pricingItem.create({ data: { ...own, id: id("item"), sku: mark, name: mark, priceCents: 1 } });
  await db.escalationRoute.create({ data: { ...own, id: id("escalation"), phoneE164: phone(71), label: mark } });
  await db.calendarBooking.create({ data: { ...own, startAt: new Date(), endAt: new Date(), notes: mark } });
  await db.callToolEvent.create({ data: { ...own, toolName: "lookup", argsJson: { mark } } });
  await db.promptVariant.create({
    data: { ...own, id: id("prompt"), name: mark, body: mark, trialsRel: { create: [{ ...own, industry: mark }] } },
  });
  await db.promptShadowRun.create({
    data: { ...own, id: id("shadow"), variantId: id("prompt"), results: { create: [{ sourceCallLogId: id("call"), reason: mark }] } },
  });
  await db.calendarConnection.create({ data: { ...own, id: id("calendar"), provider: "OUTLOOK", accountEmail: `${mark}@example.test`, accessToken: id("token") } });
  await db.localPresenceNumber.create({
    data: {
      ...own, id: id("number"), vapiPhoneNumberId: id("vapi-presence"), e164: phone(72), areaCode: "415",
      reputationChecks: { create: [{ provider: "manual", flags: [mark] }] },
    },
  });
  await db.callSignal.create({ data: { ...own, callLogId: id("call"), kind: "OBJECTION", snippet: mark } });
  return {
    ownNumber: phone(70), aiMarked: id("ai-marked"),
    demo, demoPhone: phone(10), call: id("call"), dnc: id("dnc"), dnc2: id("dnc2"), suppression: id("suppression"), suppression2: id("suppression2"),
    rule: id("rule"), item: id("item"), escalation: id("escalation"), prompt: id("prompt"), shadowRun: id("shadow"), calendar: id("calendar"),
    number: id("number"), vapiPresence: id("vapi-presence"), vapiOrg: id("vapi-org"), vapiPool: id("vapi-pool"),
    vapiProvisioned: id("vapi-provisioned"), vapiNew: id("vapi-new"), newPhone: phone(99),
  };
}

/** Makes `change` in a transaction, starts `other`, and commits only once `other` waits for that row. */
async function whileOpen(db, change, other) {
  let running;
  await db.$transaction(async (tx) => {
    await change(tx);
    running = other();
    running.catch(() => {}); // awaited below
    for (let i = 0; ; i++) {
      const [{ n }] = await db.$queryRaw`SELECT count(*)::int AS n FROM pg_locks WHERE NOT granted AND pid IN (SELECT pid FROM pg_stat_activity WHERE datname = current_database())`;
      if (n) break;
      assert.ok(i < 60, "the other request never waited for the row");
      await new Promise((ok) => setTimeout(ok, 50));
    }
  }, { timeout: 15_000 });
  return running;
}

async function cases({ check, db, org, a, b, send, assertUntouched }) {
  // CAL-066 and CAL-312: what a removed block does while a stronger one is being saved.
  const blockByHand = (email) => db.emailSuppression.create({ data: { organizationId: org.a, email, reason: "MANUAL" } });

  await check("a block that a complaint locks at that moment stays, and no removal is logged", async () => {
    const { id } = await blockByHand("locked@example.test");
    const { status } = await whileOpen(
      db,
      (tx) => tx.emailSuppression.update({ where: { id }, data: { reason: "COMPLAINED" } }),
      () => send(a.token, "DELETE /api/compliance/suppressions/:id", { params: { id } }),
    );
    assert.equal(status, 404);
    assert.equal((await db.emailSuppression.findUnique({ where: { id } }))?.reason, "COMPLAINED");
    assert.equal(await db.auditLog.count({ where: { entityId: id } }), 0, "a removal that didn't happen is logged");
    await db.emailSuppression.delete({ where: { id } });
  });

  await check("an unsubscribe is saved although the block set by hand is removed at that moment", async () => {
    const { upsertSuppression } = createRequire(import.meta.url)("../../services/notification-service/dist/lib/suppression.js");
    const email = "removed@example.test";
    const { id } = await blockByHand(email);
    await whileOpen(
      db,
      (tx) => tx.emailSuppression.delete({ where: { id } }),
      () => upsertSuppression({ email, organizationId: org.a, reason: "UNSUBSCRIBED", source: "check" }),
    );
    const rows = await db.emailSuppression.findMany({ where: { email }, select: { organizationId: true, reason: true } });
    assert.deepEqual(rows, [{ organizationId: org.a, reason: "UNSUBSCRIBED" }]);
    await db.emailSuppression.deleteMany({ where: { email } });
  });

  await check("the number shown is the caller's own, and only while it is active", async () => {
    const shown = async (who, other) =>
      JSON.parse((await send(who.token, `GET ${C}/number`, { query: { organizationId: other } })).text);
    const [ofA, ofB] = [a.ids.ownNumber, b.ids.ownNumber];
    assert.deepEqual([await shown(a, org.b), await shown(b, org.a)], [{ e164: ofA }, { e164: ofB }]);
    await db.orgVapiNumber.update({ where: { organizationId: org.a }, data: { status: "RELEASED" } });
    assert.deepEqual([await shown(a, org.b), await shown(b, org.a)], [{ e164: null }, { e164: ofB }]);
    await db.orgVapiNumber.update({ where: { organizationId: org.a }, data: { status: "ACTIVE" } });
  });

  await check("a new demo call is filed under the caller's own demo campaign", async () => {
    // Without instructions for the caller the call is refused, after its lead is stored.
    const id = randomUUID();
    const { status, text } = await send(a.token, "POST /api/demo/call", { body: { id, name: "New", phone: a.ids.newPhone } });
    assert.ok(status >= 400 && status < 500, `${status} ${text.slice(0, 200)}`);
    const lead = await db.lead.findUnique({ where: { id }, select: { organizationId: true, campaign: { select: { organizationId: true } } } });
    assert.deepEqual(lead, { organizationId: org.a, campaign: { organizationId: org.a } });
    await assertUntouched(text, "demo/call");
  });

  await check("connecting a calendar is signed for the caller's own organisation", async () => {
    const { text } = await send(a.token, `POST ${C}/calendar/connect`, { body: { provider: "GOOGLE", organizationId: org.b }, query: { organizationId: org.b } });
    const [body, signature] = new URL(JSON.parse(text).authorizeUrl).searchParams.get("state").split(".");
    const claims = JSON.parse(Buffer.from(body, "base64url"));
    assert.deepEqual([claims.organizationId, claims.provider], [org.a, "GOOGLE"]);
    const outlook = await send(a.token, `POST ${C}/calendar/connect`, { body: { provider: "OUTLOOK" } });
    const ofOutlook = new URL(JSON.parse(outlook.text).authorizeUrl).searchParams.get("state").split(".")[0];
    assert.equal(JSON.parse(Buffer.from(ofOutlook, "base64url")).provider, "OUTLOOK");
    assert.equal(signature, createHmac("sha256", process.env.NEXTAUTH_SECRET).update(body).digest("base64url"), "how the state is signed has changed");
    await assertUntouched(text, "calendar/connect");
  });

  await check("a demo call id of B's isn't told apart from a bad one", async () => {
    const demo = (id) => send(a.token, "POST /api/demo/call", { body: { id, name: "New", phone: b.ids.demoPhone } });
    const [taken, bad] = [await demo(b.ids.demo), await demo("bad")];
    assert.deepEqual(taken, bad);
    await assertUntouched(taken.text, "demo/call");
  });
}

await runIsolationCheck({
  prefix: "calling-isolation check",
  self: fileURLToPath(import.meta.url),
  service: "calling-service",
  env: { DNC_HASH_PEPPER: "isolation-check-pepper", GOOGLE_CALENDAR_CLIENT_ID: "fake-client", MICROSOFT_OAUTH_CLIENT_ID: "fake-client", VAPI_WEBHOOK_SECRET: "isolation-check-secret" },
  routes: ROUTES,
  elsewhere: ELSEWHERE,
  asksForInternalToken: true,
  // The number itself has a case. Sign-in for the sync, a text for blocked customers, and the switch of the transcript search.
  middlewareOn: { "/api/vapi": 1, "/api/demo/call": 1, [`${C}/transcript-search`]: 1 },
  unmarked: /vapi\/sync|transcript-search|call-config\/number$/,
  seed,
  cases,
  cleanUpFirst: ({ db, where }) => db.callLog.deleteMany({ where: { lead: where } }),
});

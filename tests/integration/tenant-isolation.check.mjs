// CAL-002 real-database check: one customer can't read, change or link another
// customer's CRM data. Calls every signed-in route of the built crm-service app
// against a migrated Postgres; how it works is in _isolation.mjs.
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
import { fileURLToPath } from "node:url";
import { NOT_FOUND, runIsolationCheck } from "./_isolation.mjs";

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

async function seed({ db, organizationId, mark, id, phone }) {
  await db.campaign.create({ data: { id: id("campaign"), name: mark, organizationId } });
  for (const [n, what] of ["contact", "spare"].entries()) {
    await db.contact.create({
      data: { id: id(what), businessName: `${mark} ${what}`, phone: phone(n), organizationId, ghlContactId: id(`ghl-${what}`), tags: [mark] },
    });
  }
  await db.lead.create({
    data: { id: id("lead"), businessName: mark, phone: phone(10), organizationId, campaignId: id("campaign"), contactId: id("contact") },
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
    word: mark, contact: id("contact"), spareContact: id("spare"), lead: id("lead"), note: id("note"),
    task: id("task"), deal: id("deal"), webhook: id("webhook"), webhook2: id("webhook2"), delivery: id("delivery"),
    zapier: id("zapier"), newPhone: phone(99),
  };
}

async function prepare({ db, org, a, b }) {
  // Rows of B's that already point at A's contact, from before links were checked (CAL-103).
  const stray = { organizationId: org.b, contactId: a.ids.contact };
  // The newest lead that points at A's contact is this one.
  await db.lead.create({ data: { businessName: b.mark, industry: b.mark, phone: "+14155552020", campaignId: `${b.mark}-campaign`, ...stray } });
  await db.note.create({ data: { content: b.mark, authorId: b.ids.user, ...stray } });
  await db.task.create({ data: { title: b.mark, ...stray } });
  await db.deal.create({ data: { title: b.mark, ...stray } });
}

async function cases({ check, db, org, a, b, send, settle, vendor, assertUntouched }) {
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
    }
  });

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
}

await runIsolationCheck({
  prefix: "tenant-isolation check",
  self: fileURLToPath(import.meta.url),
  service: "crm-service",
  env: { GHL_CLIENT_ID: "fake-client", GHL_CLIENT_SECRET: "fake-secret" },
  routes: ROUTES,
  elsewhere: ELSEWHERE,
  noSession: ["DELETE /api/webhooks/zapier/unsubscribe", "POST /api/webhooks/zapier/subscribe"],
  unmarked: /calendars|pipelines|custom-fields/,
  vendorAnswer: (url) =>
    /leadconnectorhq\.com$/.test(url.hostname) ? { calendars: [], pipelines: [], customFields: [], contacts: [] } : undefined,
  sentFor: (b) => `${b.mark}-token`,
  seed,
  prepare,
  cases,
});

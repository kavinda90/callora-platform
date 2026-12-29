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
import { createHmac } from "node:crypto";
import { fileURLToPath } from "node:url";
import { NOT_FOUND, runIsolationCheck } from "./_isolation.mjs";

const linksTo = (it) => ({ organizationId: it.org, contactId: it.contact, leadId: it.lead });

const ROUTES = [
  // Lists, also when they are filtered by B's ids.
  ["GET /api/contacts", () => ({}), 200, 200],
  ["GET /api/contacts", (it) => ({ query: { search: it.word } }), 200, 200],
  ["GET /api/notes", (it) => ({ query: { contactId: it.contact } }), 200, 200],
  ["GET /api/notes", (it) => ({ query: { leadId: it.lead } }), 200, 200],
  ["GET /api/tasks", (it) => ({ query: { contactId: it.contact } }), 200, 200],
  ["GET /api/tasks", (it) => ({ query: { leadId: it.lead } }), 200, 200],
  ["GET /api/deals", (it) => ({ query: { contactId: it.contact } }), 200, 200],
  ["GET /api/tasks", () => ({ query: { completed: "false" } }), 200, 200],
  ["GET /api/tasks", () => ({ query: { assignedToMe: "true" } }), 200, 200],
  ["GET /api/deals", () => ({ query: { stage: "PROSPECT" } }), 200, 200],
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
  ["GET /api/contacts/:id/timeline", (it) => ({ params: { id: it.contact } }), NOT_FOUND, 200],
  ["GET /api/deals/:id", (it) => ({ params: { id: it.deal } }), NOT_FOUND, 200],
  ["GET /api/webhooks/:id", (it) => ({ params: { id: it.webhook } }), NOT_FOUND, 200],
  ["GET /api/webhooks/:id/deliveries", (it) => ({ params: { id: it.webhook } }), NOT_FOUND, 200],
  // The page after the newest delivery, and after one of B's.
  ["GET /api/webhooks/:id/deliveries", (_it, own) => ({ params: { id: own.webhook }, query: { cursor: own.delivery } }), 200, 200],
  ["GET /api/webhooks/:id/deliveries", (it, own) => ({ params: { id: own.webhook }, query: { cursor: it.delivery } }), 200, 200],

  // A's own contact, to which rows of B's point.
  ["GET /api/contacts/:id", (_it, own) => ({ params: { id: own.contact } }), 200, 200],
  ["GET /api/contacts/:id/timeline", (_it, own) => ({ params: { id: own.contact } }), 200, 200],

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
  // Own rows that are to move to B, or to B's contact and lead: the fields are ignored.
  ["PATCH /api/contacts/:id", (it, own) => ({ params: { id: own.contact }, body: { businessName: own.word, organizationId: it.org } }), 200, 200],
  ["PATCH /api/notes/:id", (it, own) => ({ params: { id: own.note }, body: { content: own.word, ...linksTo(it) } }), 200, 200],
  ["PATCH /api/tasks/:id", (it, own) => ({ params: { id: own.task }, body: { title: own.word, ...linksTo(it) } }), 200, 200],
  ["PATCH /api/deals/:id", (it, own) => ({ params: { id: own.deal }, body: { title: own.word, ...linksTo(it) } }), 200, 200],
  ["PATCH /api/webhooks/:id", (it, own) => ({ params: { id: own.webhook }, body: { active: true, organizationId: it.org } }), 200, 200],
  ["POST /api/webhooks", () => ({ body: { url: "https://hook.example.test/new", events: ["DEAL_WON"] } }), 201, 201],

  // Changes. The first routes for notes and tasks answer 200 and change nothing.
  ["PATCH /api/contacts/:id", (it) => ({ params: { id: it.contact }, body: { businessName: "Changed" } }), NOT_FOUND, 200],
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

  // Deletes. The first three answer 200 and delete nothing of B's.
  ["DELETE /api/notes/:id", (it) => ({ params: { id: it.note } }), 200, 200],
  ["DELETE /api/tasks/:id", (it) => ({ params: { id: it.task } }), 200, 200],
  ["DELETE /api/deals/:id", (it) => ({ params: { id: it.deal } }), 200, 200],
  ["DELETE /api/contacts/:id", (it) => ({ params: { id: it.spareContact } }), NOT_FOUND, 200],
  ["DELETE /api/webhooks/:id", (it) => ({ params: { id: it.webhook } }), NOT_FOUND, 204],
  ["DELETE /api/ghl/connection", () => ({}), 204, 204],
];

/** Not called here, and why. */
const ELSEWHERE = {
  "GET /health": "no data",
  "DELETE /api/privacy/delete": "org-deletion.check.mjs",
  "GET /api/ghl-oauth/callback": "no session: a signed state names the organisation (oauthCallbackXss.test.ts)",
  "POST /api/ghl-webhook": "no session: a signature (ghlWebhook.test.ts); its events are among the cases below",
  "POST /internal/ghl/push/call-log": "internal: the caller names the organisation; among the cases below",
  "POST /internal/ghl/push/booking": "internal: the caller names the organisation; among the cases below",
};

let plan;
let madePlan;
/** What GoHighLevel has to import. */
let imported = [];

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
  await db.teamInvitation.create({
    data: {
      id: id("invitation"), organizationId, email: `${mark.toLowerCase()}@invited.example.test`, role: "MEMBER",
      tokenHash: id("invitation-hash"), invitedById: id("user"), expiresAt: new Date(Date.now() + 7 * 864e5),
    },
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
  await db.webhookDelivery.create({
    data: { webhookId: id("webhook"), organizationId, event: "DEAL_WON", payload: { mark }, status: "FAILED", createdAt: new Date(Date.now() - 36e5) },
  });
  // The other parts of the export.
  await db.callLog.create({ data: { id: id("call"), leadId: id("lead"), duration: 60, status: "COMPLETED", summary: mark } });
  await db.emailLog.create({ data: { id: id("email"), organizationId, recipient: `${mark}@example.test`, subject: mark, status: "SENT" } });
  await db.contactAttempt.create({
    data: { id: id("attempt"), organizationId, channel: "CALL", stepKey: id("step"), destination: phone(0), leadId: id("lead") },
  });
  await db.blacklist.create({ data: { id: id("blocked"), organizationId, phoneNumber: phone(20), reason: mark } });
  await db.usageRecord.create({ data: { id: id("usage"), organizationId, periodStart: new Date(), periodEnd: new Date() } });
  plan ??= await db.plan.findFirst();
  if (!plan) {
    plan = await db.plan.create({ data: { tier: "FREE", name: "FREE", monthlyCallQuota: 1, monthlyLeadQuota: 1, seatLimit: 1, priceCents: 0, stripePriceId: id("price") } });
    madePlan = plan.id;
  }
  // No Stripe customer: there is no stand-in for Stripe here.
  await db.subscription.create({ data: { id: id("subscription"), organizationId, planId: plan.id, status: "ACTIVE" } });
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

  // For the history: B's lead has the phone number of A's contact, and B's email went to it.
  const { phone } = await db.contact.findUnique({ where: { id: a.ids.contact } });
  const lead = await db.lead.create({ data: { businessName: b.mark, phone, organizationId: org.b, campaignId: `${b.mark}-campaign` } });
  await db.callLog.create({ data: { leadId: lead.id, duration: 60, status: "COMPLETED", summary: b.mark } });
  await db.note.create({ data: { content: b.mark, authorId: b.ids.user, organizationId: org.b, leadId: lead.id } });
  await db.task.create({ data: { title: b.mark, completed: true, completedAt: new Date(), ...stray } });
  await db.emailCampaign.create({
    data: {
      organizationId: org.b, name: b.mark, subject: b.mark, htmlBody: "x", fromName: "x", fromEmail: "x@example.test",
      sends: { create: { ...stray, email: "x@example.test", status: "SENT", sentAt: new Date() } },
    },
  });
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

  await check("the export holds one of everything, so that a part without its filter shows", async () => {
    const { status, text } = await send(b.token, "GET /api/privacy/export");
    assert.equal(status, 200, text.slice(0, 200));
    const { exportedAt, exportedBy, billingHistory, ...parts } = JSON.parse(text);
    // The other parts: org-deletion.check.mjs fills every table for two customers and looks through the whole file.
    const filled = [
      "organization", "subscription", "usage", "users", "invitations", "contacts", "leads", "deals", "tasks", "notes", "campaigns",
      "callLogs", "emailLogs", "contactAttempts", "blacklist", "webhooks", "webhookDeliveries", "ghlConnections", "ghlSyncEvents",
    ];
    for (const name of filled) assert.ok(JSON.stringify(parts[name] ?? "").includes(b.mark), `${name} holds nothing of B's`);
  });

  // Both customers know the same people: the same number and the same ids at GoHighLevel.
  await check("GoHighLevel's contacts, deals and replies reach only the customer they came for", async () => {
    const both = [org.b, org.a];
    const [phone, email] = ["+14155554001", "shared@example.test"];
    for (const organizationId of both) {
      const known = { organizationId, businessName: "Shared", phone, ghlContactId: "shared-contact" };
      const contact = await db.contact.create({ data: known });
      // Known to B with another number, so that A's reply can't be stopped through B's contact.
      const second = organizationId === org.a ? { phone: "+14155554002", email } : { phone: "+14155554003", id: `${b.mark}-second` };
      const { id: contactId } = await db.contact.create({ data: { ...known, ...second, ghlContactId: "shared-second" } });
      // An old wrong link: a deal of B's with A's contact (CAL-120).
      if (organizationId === org.a) await db.deal.create({ data: { organizationId: org.b, title: "Old link", contactId } });
      await db.deal.create({ data: { organizationId, title: "Shared", contactId: contact.id, ghlOpportunityId: "shared-deal" } });
      await db.outreachSequence.create({
        data: {
          organizationId, name: "Shared", personaFromName: "Shared", status: "RUNNING", stopOnReply: true,
          recipients: { create: [{ organizationId, email, status: "ACTIVE" }, { organizationId, phone: "(415) 555-4002", status: "ACTIVE" }] },
        },
      });
    }
    await assertUntouched("", "").catch(() => {}); // B's new rows are the new start
    const own = { organizationId: org.a };
    /** Until the work after the answer is done. */
    const until = async (what, done) => {
      for (let n = 0; n < 60; n++) {
        if (await done()) return;
        await new Promise((next) => setTimeout(next, 50));
      }
      assert.fail(`${what}: nothing happened for A`);
    };
    const named = (businessName) => () => db.contact.count({ where: { ...own, businessName } });
    const event = async (body) => {
      const event = { locationId: `${a.mark}-location`, ...body };
      const signature = createHmac("sha256", WEBHOOK_SECRET).update(JSON.stringify(event)).digest("hex");
      const { status, text } = await send(null, "POST /api/ghl-webhook", { body: event }, { "x-ghl-signature": signature });
      assert.equal(status, 202, text);
    };
    try {
      // Found by its id, then by its number, then by a number that only B knows.
      for (const [name, contact] of [["Imported 1", { id: "shared-contact", phone }], ["Imported 2", { id: "new-id", phone }], ["Imported 3", { id: "id-3", phone: "+14155554003" }]]) {
        imported = [{ ...contact, companyName: name }];
        const { status, text } = await send(a.token, "POST /api/ghl/bulk-import", { body: { maxPages: 1 } });
        assert.equal(status, 200, text);
        await until(name, named(name));
        await assertUntouched(text, name);
      }
      await event({ type: "ContactUpdate", contact: { id: "new-id", phone, companyName: "From an event" } });
      await until("ContactUpdate", named("From an event"));
      await assertUntouched("", "ContactUpdate");

      const deal = { id: "shared-deal", name: "Deal 1", pipelineId: "p", pipelineStageId: "s", contactId: "shared-second" };
      await event({ type: "OpportunityUpdate", opportunity: deal });
      await until("a known deal", () => db.deal.count({ where: { ...own, title: "Deal 1" } }));
      await event({ type: "OpportunityCreate", opportunity: { ...deal, id: "new-deal", name: "Deal 2" } });
      await until("a new deal", () => db.deal.count({ where: { ...own, title: "Deal 2" } }));
      await assertUntouched("", "OpportunityUpdate");

      // By the email address, and by the number, which is written differently.
      await event({ type: "InboundMessage", contactId: "shared-second", messageType: "SMS", body: "Stop" });
      await until("a reply", async () => (await db.outreachRecipient.count({ where: { ...own, status: "REPLIED" } })) === 2);
      await assertUntouched("", "InboundMessage");
    } finally {
      imported = [];
      const where = { organizationId: { in: both } };
      await db.outreachSequence.deleteMany({ where });
      await db.deal.deleteMany({ where: { ...where, OR: [{ ghlOpportunityId: { in: ["shared-deal", "new-deal"] } }, { title: "Old link" }] } });
      await db.contact.deleteMany({ where: { ...where, ghlContactId: { in: ["shared-contact", "shared-second", "new-id", "id-3"] } } });
      await assertUntouched("", "").catch(() => {}); // B's rows of this case are gone again
    }
  });

  await check("a contact with deals stays, and the answer says why; without them its notes stay (CAL-281)", async () => {
    const contact = await db.contact.create({ data: { organizationId: org.a, businessName: "Has a deal", phone: "+14155552031" } });
    const links = { organizationId: org.a, contactId: contact.id };
    const deal = await db.deal.create({ data: { title: "x", ...links } });
    const note = await db.note.create({ data: { content: "x", authorId: a.ids.user, ...links } });
    const remove = () => send(a.token, "DELETE /api/contacts/:id", { params: { id: contact.id } });
    const refused = await remove();
    assert.deepEqual([refused.status, JSON.parse(refused.text).error], [409, "contact_has_deals"]);
    const again = await send(a.token, "POST /api/contacts", { body: { businessName: "Twice", phone: "415 555 2031" } });
    assert.equal(again.status, 409);
    await db.deal.delete({ where: { id: deal.id } });
    assert.equal((await remove()).status, 200);
    assert.equal((await db.note.delete({ where: { id: note.id } })).contactId, null);
  });

  await check("the link that connects GoHighLevel names the caller's own organisation", async () => {
    const { text } = await send(a.token, "POST /api/ghl/connect", { body: { organizationId: org.b }, query: { organizationId: org.b } });
    const [state] = new URL(JSON.parse(text).authorizeUrl).searchParams.get("state").split(".");
    assert.equal(JSON.parse(Buffer.from(state, "base64url")).organizationId, org.a);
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

const WEBHOOK_SECRET = "fake-webhook-secret";

await runIsolationCheck({
  prefix: "tenant-isolation check",
  self: fileURLToPath(import.meta.url),
  service: "crm-service",
  env: { GHL_CLIENT_ID: "fake-client", GHL_CLIENT_SECRET: "fake-secret", GHL_WEBHOOK_SECRET: WEBHOOK_SECRET },
  routes: ROUTES,
  elsewhere: ELSEWHERE,
  noSession: ["DELETE /api/webhooks/zapier/unsubscribe", "POST /api/webhooks/zapier/subscribe"],
  unmarked: /calendars|pipelines|custom-fields/,
  vendorAnswer: (url) =>
    /leadconnectorhq\.com$/.test(url.hostname) ? { calendars: [], pipelines: [], customFields: [], contacts: imported } : undefined,
  sentFor: (b) => `${b.mark}-token`,
  seed,
  prepare,
  cases,
  cleanUpFirst: async ({ db, where }) => {
    await db.callLog.deleteMany({ where: { lead: where } });
    await db.subscription.deleteMany({ where });
    if (madePlan) await db.plan.deleteMany({ where: { id: madePlan } });
  },
});

// CAL-249 real-database check: one customer can't read or change another customer's
// email campaigns, lists, templates, automations, sequences, sender domains or
// mailboxes. Calls every signed-in route of the built notification-service app; how it
// works is in _isolation.mjs.
//
//   DATABASE_URL=postgresql://...@localhost:5432/... \
//     node tests/integration/notification-isolation.check.mjs
//
// Run by the `migrations` job in .github/workflows/ci.yml. Resend and billing-service
// are stand-ins, and no email is sent: any other request that leaves this machine fails it.

import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { NOT_FOUND, runIsolationCheck } from "./_isolation.mjs";

const M = "/api/email-marketing";
const COLD = "/api/cold-email/sequences";
const OUT = "/api/outreach/sequences";
const DOMAINS = "/api/cold-email/domains";
const SENDERS = "/api/cold-email/senders";
const OFF = 409;

const byId = (key, body) => (it) => ({ params: { id: it[key] }, ...(body && { body: typeof body === "function" ? body(it) : body }) });
/** A list: of the caller, after a row of B's, and after the caller's own newest row. */
const pages = (path, key, parent) => {
  const at = (id, cursor) => ({ ...(parent && { params: { id } }), query: cursor ? { cursor } : {} });
  return [
    ...(parent ? [[`GET ${path}`, (it) => at(it[parent]), NOT_FOUND, 200]] : []),
    [`GET ${path}`, (_it, own) => at(own[parent]), 200, 200],
    [`GET ${path}`, (it, own) => at(own[parent], it[key]), 200, 200],
    [`GET ${path}`, (_it, own) => at(own[parent], own[key]), 200, 200],
  ];
};
/** B's step under B's sequence and under A's, and A's step under B's sequence. */
const steps = (method, path, key, body, done) =>
  [(it) => [it.draft, it.step], (it, own) => [own.draft, it.step], (it, own) => [it.draft, own.step]].map((ids) => [
    `${method} ${path}/:id/steps/:stepId`,
    (it, own) => {
      const [id, stepId] = ids({ draft: it[key], step: it[`${key}Step`] }, { draft: own[key], step: own[`${key}Step`] });
      return { params: { id, stepId }, ...(body && { body }) };
    },
    NOT_FOUND,
    done,
  ]);
const csv = (it) => {
  const body = new FormData();
  body.append("file", new Blob([`email\n${it.name}.csv@example.test\n`], { type: "text/csv" }), "people.csv");
  return body;
};

const TEXT = { subject: "New", htmlBody: "<p>New</p>" };
const MAIL_STEP = { subjectTemplate: "New", bodyTemplate: "<p>New</p>" };
const campaign = (from, listIds = []) => ({ ...TEXT, name: "New", fromName: "New", fromEmail: `new@${from.domainName}`, listIds });
const sends = (it) => [{ kind: "SEND_EMAIL", templateId: it.template }];
const AUTOMATION = { name: "New", trigger: "LEAD_QUALIFIED" };
const SEQUENCE = { name: "New", personaFromName: "New" };

const ROUTES = [
  // Email marketing
  ...pages(`${M}/campaigns`, "campaign"),
  [`GET ${M}/campaigns/:id`, byId("campaign"), NOT_FOUND, 200],
  [`GET ${M}/campaigns/:id/analytics`, byId("campaign"), NOT_FOUND, 200],
  ...pages(`${M}/campaigns/:id/recipients`, "send", "campaign"),
  ...pages(`${M}/lists`, "list"),
  [`GET ${M}/lists/:id`, byId("list"), NOT_FOUND, 200],
  ...pages(`${M}/lists/:id/members`, "member", "list"),
  [`GET ${M}/templates`, () => ({}), 200, 200],
  [`GET ${M}/templates/:id`, byId("template"), NOT_FOUND, 200],
  [`GET ${M}/automations`, () => ({}), 200, 200],

  [`POST ${M}/campaigns`, (it, own) => ({ body: { ...campaign(own), organizationId: it.org } }), 201, 201],
  [`POST ${M}/campaigns`, (it, own) => ({ body: campaign(own, [it.list]) }), 400, 201],
  [`POST ${M}/campaigns`, (it) => ({ body: campaign(it) }), 400, 201],
  [`PATCH ${M}/campaigns/:id`, byId("campaign", { name: "New" }), NOT_FOUND, 200],
  [`PATCH ${M}/campaigns/:id`, (it, own) => ({ params: { id: own.campaign }, body: { listIds: [it.list], organizationId: it.org } }), NOT_FOUND, 200],
  [`PATCH ${M}/campaigns/:id`, (it, own) => ({ params: { id: own.campaign }, body: { fromEmail: `new@${it.domainName}` } }), 400, 200],
  // 429: past the checks of who it belongs to, there is no plan.
  [`POST ${M}/campaigns/:id/test-send`, byId("campaign", (it) => ({ testRecipient: it.email })), NOT_FOUND, 429],
  [`POST ${M}/campaigns/:id/test-send`, (it, own) => ({ params: { id: own.campaign }, body: { testRecipient: it.email } }), 400, 429],
  // Switched off for everyone. When they are switched on, this fails and they need real cases.
  [`POST ${M}/campaigns/:id/send`, byId("campaign", {}), OFF, OFF],
  [`POST ${M}/campaigns/:id/schedule`, byId("campaign", {}), OFF, OFF],
  [`POST ${M}/campaigns/:id/resume`, byId("campaign", {}), OFF, OFF],
  [`POST ${M}/campaigns/:id/pause`, byId("sending", {}), NOT_FOUND, 200],

  [`POST ${M}/lists`, (it) => ({ body: { name: "New", organizationId: it.org } }), 201, 201],
  [`PATCH ${M}/lists/:id`, byId("list", { description: "New" }), NOT_FOUND, 200],
  [`POST ${M}/lists/:id/contacts`, byId("list", { emails: ["new@example.test"] }), NOT_FOUND, 200],
  [`POST ${M}/lists/:id/contacts`, (it, own) => ({ params: { id: own.list }, body: { contactIds: [it.contact] } }), 200, 200],
  [`POST ${M}/lists/:id/import`, byId("list", csv), NOT_FOUND, 200],
  [`DELETE ${M}/lists/:id/contacts/:memberId`, (it, own) => ({ params: { id: own.list, memberId: it.member } }), NOT_FOUND, 204],
  [`DELETE ${M}/lists/:id/contacts/:memberId`, (it) => ({ params: { id: it.list, memberId: it.member2 } }), NOT_FOUND, 204],

  [`POST ${M}/templates`, (it) => ({ body: { ...TEXT, name: "New", organizationId: it.org } }), 201, 201],
  [`PATCH ${M}/templates/:id`, byId("template", { name: "New" }), NOT_FOUND, 200],
  [`POST ${M}/automations`, (it) => ({ body: { ...AUTOMATION, sequence: sends(it), organizationId: it.org } }), NOT_FOUND, 201],
  [`PATCH ${M}/automations/:id`, byId("automation", { name: "New" }), NOT_FOUND, 200],
  [`PATCH ${M}/automations/:id`, (it, own) => ({ params: { id: own.automation }, body: { sequence: sends(it) } }), NOT_FOUND, 200],
  // Switching off also stops the emails that are due.
  [`PATCH ${M}/automations/:id/activate`, byId("automation", { active: false }), NOT_FOUND, 200],

  // Cold email
  ...pages(COLD, "running"),
  [`GET ${COLD}`, () => ({ query: { status: "RUNNING" } }), 200, 200],
  [`GET ${COLD}/:id`, byId("draft"), NOT_FOUND, 200],
  ...pages(`${COLD}/:id/recipients`, "recipient", "draft"),
  ...pages(`${COLD}/:id/replies`, "reply", "draft"),
  [`POST ${COLD}/_verify-preview`, () => ({ body: { emails: ["info@example.test"] } }), 200, 200],
  [`POST ${COLD}/_lint-preview`, () => ({ body: { subject: "New", html: "New" } }), 200, 200],
  [`POST ${COLD}`, (it) => ({ body: { ...SEQUENCE, organizationId: it.org } }), 201, 201],
  [`PATCH ${COLD}/:id`, byId("draft", { throttlePerHour: 2 }), NOT_FOUND, 200],
  [`PATCH ${COLD}/:id`, (it, own) => ({ params: { id: own.draft }, body: { throttlePerHour: 3, organizationId: it.org } }), 200, 200],
  [`POST ${COLD}/:id/steps`, byId("draft", MAIL_STEP), NOT_FOUND, 201],
  ...steps("PATCH", COLD, "draft", { waitDays: 4 }, 200),
  [`POST ${COLD}/:id/recipients`, byId("draft", { emails: [{ email: "new@example.test" }] }), NOT_FOUND, 200],
  [`POST ${COLD}/:id/recipients`, (it, own) => ({ params: { id: own.draft }, body: { contactIds: [it.contact] } }), 200, 200],
  [`POST ${COLD}/:id/recipients`, (it, own) => ({ params: { id: own.draft }, body: { emails: [{ email: "n@example.test", contactId: it.contact }] } }), NOT_FOUND, 200],
  [`POST ${COLD}/:id/recipients`, (it, own) => ({ params: { id: own.draft }, body: { emails: [{ email: "n@example.test", leadId: it.lead }] } }), NOT_FOUND, 200],
  [`POST ${COLD}/:id/recipients/import`, byId("draft", csv), NOT_FOUND, 200],
  [`POST ${COLD}/:id/pause`, byId("running", {}), NOT_FOUND, 200],
  [`POST ${COLD}/:id/resume`, byId("running", {}), NOT_FOUND, 200],

  // Outreach
  [`GET ${OUT}`, () => ({}), 200, 200],
  [`GET ${OUT}/:id`, byId("outreach"), NOT_FOUND, 200],
  [`POST ${OUT}`, (it) => ({ body: { ...SEQUENCE, organizationId: it.org } }), 201, 201],
  [`POST ${OUT}/:id/steps`, byId("outreach", { kind: "EMAIL", ...MAIL_STEP }), NOT_FOUND, 201],
  ...steps("PATCH", OUT, "outreach", { waitDays: 4 }, 200),
  [`POST ${OUT}/:id/recipients`, byId("outreach", { recipients: [{ email: "new@example.test" }] }), NOT_FOUND, 200],
  [`POST ${OUT}/:id/recipients`, (it, own) => ({ params: { id: own.outreach }, body: { recipients: [{ email: "n@example.test", contactId: it.contact }] } }), NOT_FOUND, 200],
  [`POST ${OUT}/:id/recipients`, (it, own) => ({ params: { id: own.outreach }, body: { recipients: [{ email: "n@example.test", leadId: it.lead }] } }), NOT_FOUND, 200],
  [`POST ${OUT}/:id/pause`, byId("outreachRunning", {}), NOT_FOUND, 200],
  [`POST ${OUT}/:id/resume`, byId("outreachRunning", {}), NOT_FOUND, 200],

  // Domains and mailboxes
  [`GET ${DOMAINS}`, () => ({}), 200, 200],
  [`GET ${DOMAINS}/:id`, byId("domain"), NOT_FOUND, 200],
  [`POST ${DOMAINS}`, (it, own) => ({ body: { domain: `new-${own.domainName}`, organizationId: it.org } }), 201, 201],
  // Each name is registered once, whoever asks.
  [`POST ${DOMAINS}`, (it) => ({ body: { domain: it.domainName } }), 409, 409],
  [`POST ${DOMAINS}/:id/verify`, byId("domain", {}), NOT_FOUND, 200],
  [`POST ${DOMAINS}/:id/senders`, byId("domain", (it) => ({ fromEmail: `new@${it.domainName}`, fromName: "New" })), NOT_FOUND, 201],
  [`POST ${DOMAINS}/:id/senders`, (it, own) => ({ params: { id: own.domain }, body: { fromEmail: `other@${it.domainName}`, fromName: "New" } }), 400, 201],
  [`PATCH ${SENDERS}/:id`, byId("sender", { status: "PAUSED" }), NOT_FOUND, 200],
  [`PATCH ${SENDERS}/:id`, (it, own) => ({ params: { id: own.sender }, body: { fromName: "New", domainId: it.domain } }), 200, 200],

  // Last: these take away what others need.
  ...steps("DELETE", COLD, "draft", null, 204).slice(0, 1),
  ...steps("DELETE", COLD, "extra", null, 204).slice(1, 2),
  ...steps("DELETE", OUT, "outreach", null, 204).slice(0, 1),
  ...steps("DELETE", OUT, "outreachExtra", null, 204).slice(1, 2),
  [`POST ${COLD}/:id/launch`, byId("draft", { skipVerification: true }), NOT_FOUND, 200],
  [`POST ${OUT}/:id/launch`, byId("outreach", {}), NOT_FOUND, 200],
  [`DELETE ${SENDERS}/:id`, byId("sender"), NOT_FOUND, 204],
  [`DELETE ${DOMAINS}/:id`, byId("domain2"), NOT_FOUND, 204],
  [`DELETE ${M}/campaigns/:id`, byId("campaign"), NOT_FOUND, 204],
  [`DELETE ${M}/lists/:id`, byId("list"), NOT_FOUND, 204],
  [`DELETE ${M}/templates/:id`, byId("template"), NOT_FOUND, 204],
];

const INTERNAL = "internal: the caller names the organisation";
const OPERATOR = "Callora's operators only (domainStatus.test.ts)";
const LINK = "no session: a signed link in an email (optOut.test.ts, coldEmailSecrets.test.ts)";
const SIGNED = "no session: Resend's signature (resendWebhook.test.ts, coldEmailInbound.test.ts)";
const ADMIN = "/api/cold-email/admin";
const ELSEWHERE = {
  "GET /health": "no data",
  "POST /api/email/webhook/resend": SIGNED,
  "POST /api/cold-email/inbound/resend": SIGNED,
  "GET /api/email/unsubscribe": LINK,
  "POST /api/email/unsubscribe": LINK,
  "GET /api/cold-email/track/open/:sendId/:hashWithExt": LINK,
  "GET /api/cold-email/track/click/:sendId/:hash": LINK,
  "GET /internal/templates": "internal: no organisation",
  "POST /internal/send-email": INTERNAL,
  "POST /internal/outreach/call-result": INTERNAL,
  ...Object.fromEntries(
    [
      "GET /domains", "POST /domains", "GET /domains/:id", "PATCH /domains/:id", "POST /domains/:id/verify", "POST /domains/:id/senders",
      "PATCH /senders/:id", "DELETE /senders/:id",
    ].map((route) => [route.replace(" ", ` ${ADMIN}`), OPERATOR]),
  ),
};

/** Resend, and billing's spending limit. */
function vendorAnswer(url, init) {
  if (url.hostname === "billing.test") return { ok: true };
  if (url.hostname !== "api.resend.com" || !url.pathname.startsWith("/domains")) return null;
  const id = url.pathname.split("/")[2] ?? `resend-of-${JSON.parse(init.body).name}`;
  return { id, status: "verified", records: [] };
}

async function seed({ db, organizationId, mark, id, phone }) {
  const own = { organizationId };
  const email = `${mark}@example.test`;
  const domainName = `${mark}.test`;
  const hoursAgo = (n) => new Date(Date.now() - n * 36e5);

  await db.campaign.create({ data: { ...own, id: id("calls"), name: mark } });
  await db.lead.create({ data: { ...own, id: id("lead"), businessName: mark, phone: phone(1), campaignId: id("calls") } });
  await db.contact.create({ data: { ...own, id: id("contact"), businessName: mark, phone: phone(2), email } });

  const verified = { spfVerified: true, dkimVerified: true, dmarcVerified: true };
  await db.coldEmailDomain.create({
    data: {
      ...own, ...verified, id: id("domain"), domain: domainName, resendDomainId: id("resend"), status: "ACTIVE", warmupStartedAt: hoursAgo(9),
      senders: { create: [{ id: id("sender"), fromEmail: `first@${domainName}`, fromName: mark }] },
    },
  });
  await db.coldEmailDomain.create({ data: { ...own, id: id("domain2"), domain: `second-${domainName}`, resendDomainId: id("resend2") } });

  const letter = { ...TEXT, htmlBody: mark, fromName: mark, fromEmail: `first@${domainName}` };
  await db.emailRecipientList.create({
    data: {
      ...own, id: id("list"), name: mark,
      members: { create: ["member", "member2"].map((what, n) => ({ id: id(what), email: `${what}.${email}`, source: "MANUAL", subscribedAt: hoursAgo(n) })) },
    },
  });
  // Each list below has an older row, for the page after the newest.
  await db.emailRecipientList.create({ data: { ...own, id: id("older-list"), name: mark, createdAt: hoursAgo(1) } });
  await db.emailCampaign.create({
    data: {
      ...own, ...letter, id: id("campaign"), name: mark, recipientLists: { create: [{ listId: id("list") }] },
      sends: { create: [{ ...own, id: id("send"), email, openedAt: new Date() }, { ...own, email: `older.${email}`, createdAt: hoursAgo(1) }] },
    },
  });
  await db.emailCampaign.create({ data: { ...own, ...letter, id: id("sending"), name: mark, status: "SENDING", createdAt: hoursAgo(1) } });
  await db.emailTemplate.create({ data: { ...own, ...TEXT, id: id("template"), name: mark } });
  await db.emailAutomation.create({
    data: {
      ...own, ...AUTOMATION, id: id("automation"), name: mark, active: true, sequence: [{ kind: "SEND_EMAIL", templateId: id("template") }],
      runs: { create: [{ ...own, status: "PAUSED", context: { email } }] },
    },
  });

  const persona = { ...own, personaFromName: mark, name: mark };
  const coldStep = (what, order) => ({ id: id(what), order, subjectTemplate: mark, bodyTemplate: mark });
  await db.coldSequence.create({
    data: {
      ...persona, id: id("draft"), createdAt: hoursAgo(1), steps: { create: [coldStep("step", 0)] },
      recipients: { create: [{ ...own, id: id("recipient"), email }, { ...own, email: `older.${email}`, createdAt: hoursAgo(1) }] },
    },
  });
  await db.coldSequence.create({ data: { ...persona, id: id("running"), status: "RUNNING" } });
  await db.coldSequence.create({ data: { ...persona, id: id("extra"), createdAt: hoursAgo(2), steps: { create: [coldStep("extra-step", 0)] } } });
  const reply = { ...own, sequenceId: id("draft"), recipientId: id("recipient"), fromEmail: email, subject: mark, bodyText: mark };
  await db.coldReply.create({ data: { ...reply, id: id("reply") } });
  await db.coldReply.create({ data: { ...reply, receivedAt: hoursAgo(1) } });

  const outreachStep = (what) => ({ id: id(what), order: 0, kind: "EMAIL", subjectTemplate: mark, bodyTemplate: mark });
  await db.outreachSequence.create({
    data: {
      ...persona, id: id("outreach"), steps: { create: [outreachStep("outreach-step")] },
      recipients: { create: [{ ...own, email }] },
    },
  });
  await db.outreachSequence.create({ data: { ...persona, id: id("outreach-running"), status: "RUNNING" } });
  await db.outreachSequence.create({ data: { ...persona, id: id("outreach-extra"), steps: { create: [outreachStep("outreach-extra-step")] } } });

  const ids = (...names) => Object.fromEntries(names.map((name) => [name.replace(/-(\w)/g, (_m, c) => c.toUpperCase()), id(name)]));
  return {
    ...ids("lead", "contact", "domain", "domain2", "sender", "list", "member", "member2", "campaign", "sending", "send", "template", "automation"),
    ...ids("draft", "running", "extra", "extra-step", "recipient", "reply", "outreach", "outreach-step", "outreach-running", "outreach-extra", "outreach-extra-step"),
    draftStep: id("step"), email, domainName, name: `new-${mark}`,
  };
}

async function cases({ check, db, org, a, b, send, assertUntouched }) {
  const own = (name) => `${name}@${a.ids.domainName}`;
  const people = { mine: own("opted-out"), theirs: own("opted-out-at-b") };
  await db.emailSuppression.create({ data: { email: people.mine, organizationId: org.a, reason: "UNSUBSCRIBE" } });
  await db.emailSuppression.create({ data: { email: people.theirs, organizationId: org.b, reason: "UNSUBSCRIBE" } });
  await assertUntouched("", "").catch(() => {}); // B's new row is the new start

  const file = () => {
    const body = new FormData();
    body.append("file", new Blob([`email\n${people.mine}\n${people.theirs}\n`], { type: "text/csv" }), "people.csv");
    return body;
  };
  const both = [people.mine, people.theirs];
  const members = () => db.emailRecipientListMember.findMany({ where: { listId: a.ids.list, email: { in: both } } });
  const recipients = () => db.coldRecipient.findMany({ where: { sequenceId: a.ids.draft, email: { in: both } } });
  for (const [route, id, body, read] of [
    [`POST ${M}/lists/:id/contacts`, a.ids.list, () => ({ emails: both }), members],
    [`POST ${M}/lists/:id/import`, a.ids.list, file, members],
    [`POST ${COLD}/:id/recipients`, a.ids.draft, () => ({ emails: both.map((email) => ({ email })) }), recipients],
    [`POST ${COLD}/:id/recipients/import`, a.ids.draft, file, recipients],
  ]) {
    await check(`an opt-out counts only for the customer it was given to: ${route}`, async () => {
      const { status, text } = await send(a.token, route, { params: { id }, body: body() });
      assert.equal(status, 200, text);
      const added = await read();
      assert.deepEqual(added.map((row) => row.email), [people.theirs]);
      const table = read === members ? db.emailRecipientListMember : db.coldRecipient;
      await table.deleteMany({ where: { id: { in: added.map((row) => row.id) } } });
      await assertUntouched(text, route);
    });
  }

  await check("a campaign's daily opens are its own", async () => {
    const { text } = await send(a.token, `GET ${M}/campaigns/:id/analytics`, { params: { id: a.ids.campaign } });
    assert.equal(JSON.parse(text).dailyOpensTrend.reduce((sum, day) => sum + day.opens, 0), 1, text);
    await assertUntouched(text, "analytics");
  });

  await check("a campaign wrongly linked to another customer's list doesn't show it", async () => {
    const link = { campaignId: a.ids.campaign, listId: b.ids.list };
    await db.emailCampaignList.create({ data: link });
    const { status, text } = await send(a.token, `GET ${M}/campaigns/:id`, { params: { id: a.ids.campaign } });
    await db.emailCampaignList.deleteMany({ where: link });
    assert.equal(status, 200, text);
    assert.ok(text.includes(a.ids.list), text);
    await assertUntouched(text, "campaign");
  });
}

await runIsolationCheck({
  prefix: "notification-isolation check",
  self: fileURLToPath(import.meta.url),
  service: "notification-service",
  env: { RESEND_API_KEY: "fake-key", COLD_EMAIL_SENDING_ENABLED: "true" },
  routes: ROUTES,
  elsewhere: ELSEWHERE,
  unmarked: /$^/,
  vendorAnswer,
  seed,
  cases,
});

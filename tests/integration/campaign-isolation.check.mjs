// CAL-249 real-database check: one customer can't read or change another customer's
// campaigns, call results, coaching, settings or team. Calls every signed-in route of the
// built campaign-service app; how it works is in _isolation.mjs.
//
//   DATABASE_URL=postgresql://...@localhost:5432/... \
//     node tests/integration/campaign-isolation.check.mjs
//
// Run by the `migrations` job in .github/workflows/ci.yml. It starts no call.

import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { NOT_FOUND, runIsolationCheck } from "./_isolation.mjs";

const campaign = (it) => ({ params: { id: it.campaign } });

const ROUTES = [
  ["GET /api/campaigns", () => ({}), 200, 200],
  ["GET /api/campaigns/:id", campaign, NOT_FOUND, 200],
  ["GET /api/campaigns/:id", (_it, own) => campaign(own), 200, 200],
  ["GET /api/campaigns/:id/progress", campaign, NOT_FOUND, 200],
  ["GET /api/campaigns/:id/followups/pending", campaign, 200, 200],
  ["GET /api/analytics-pro/cost", () => ({}), 200, 200],
  ["GET /api/analytics-pro/cost/daily", () => ({}), 200, 200],
  ["GET /api/analytics-pro/scorecards", () => ({}), 200, 200],
  ["GET /api/analytics-pro/scorecards", () => ({ query: { flagged: "1" } }), 200, 200],
  ["GET /api/analytics-pro/scorecards/:id", (it) => ({ params: { id: it.scorecard } }), NOT_FOUND, 200],
  ["GET /api/analytics-pro/funnel", () => ({}), 200, 200],
  ["GET /api/analytics-pro/funnel", () => ({ query: { weekStart: WEEK } }), 200, 200],
  ["GET /api/coaching/digests", () => ({}), 200, 200],
  ["GET /api/coaching/digests/:id", (it) => ({ params: { id: it.digest } }), NOT_FOUND, 200],
  ["GET /api/onboarding/checklist", () => ({}), 200, 200],
  ["GET /api/onboarding/templates", () => ({}), 200, 200],
  ["GET /api/settings", () => ({}), 200, 200],
  ["GET /api/settings/ai-caller", () => ({}), 200, 200],
  ["GET /api/settings/team", () => ({}), 200, 200],

  ["POST /api/campaigns", (it) => ({ body: { name: "New", organizationId: it.org } }), 201, 201],
  ["PATCH /api/campaigns/:id/followup-settings", (it) => ({ ...campaign(it), body: { maxRetryAttempts: 7 } }), NOT_FOUND, 200],
  ["POST /api/campaigns/:id/import", (it) => ({ ...campaign(it), body: { leads: [{ name: "New", phone: it.newPhone }] } }), NOT_FOUND, 200],
  ["POST /api/campaigns/:id/scrape", (it) => ({ ...campaign(it), body: { keyword: "cafe", location: "Austin" } }), NOT_FOUND, 200],
  // 409 is past the ownership check: no lead has consent, so nobody is called.
  ["POST /api/campaigns/:id/call", campaign, NOT_FOUND, 409],
  ["POST /api/campaigns/:id/call-leads", campaign, NOT_FOUND, 409],
  ["POST /api/campaigns/:id/followups", campaign, NOT_FOUND, 200],
  ["POST /api/campaigns/:id/cancel", campaign, NOT_FOUND, 200],
  // An old week without calls, so nothing is asked of Gemini.
  ["POST /api/coaching/generate", (it) => ({ body: { userId: it.user, weekStartUtc: "2020-01-06T00:00:00.000Z" } }), NOT_FOUND, 200],
  ["POST /api/onboarding/sandbox", (it) => ({ body: { enabled: true, organizationId: it.org } }), 200, 200],
  ["POST /api/onboarding/templates/:slug/clone", (it) => ({ params: { slug: it.template } }), 201, 201],
  ["PATCH /api/settings/ai-caller", (it) => ({ body: { aiCallerName: "New", aiCallerCompany: "New", organizationId: it.org } }), 200, 200],
  ["PATCH /api/settings", (it) => ({ body: { onboardingStep: "done", organizationId: it.org } }), 200, 200],
  ["POST /api/settings", () => ({ body: {} }), 410, 410],
  ["PATCH /api/settings/team/:userId/role", (it) => ({ params: { userId: it.user }, body: { role: "ADMIN" } }), NOT_FOUND, 200],
  ["PATCH /api/settings/team/:userId/role", (it) => ({ params: { userId: it.colleague }, body: { role: "VIEWER" } }), NOT_FOUND, 200],
];

const ELSEWHERE = { "GET /health": "no data" };

const DAY = 864e5;
const WEEK = "2026-01-05T00:00:00.000Z";
/** So different that a sum over both customers shows. */
const CALLS = { a: 3, b: 5000 };

async function seed({ db, run, organizationId, mark, id, phone }) {
  const text = { aiCallerName: mark, aiCallerCompany: mark, aiSystemPrompt: mark, vapiPhoneNumber: id("number") };
  await db.organization.update({ where: { id: organizationId }, data: text });
  await db.user.create({
    data: { id: id("colleague"), email: `${mark}-2@example.test`, password: "x", name: mark, role: "MEMBER", organizationId, emailVerified: true },
  });
  for (const what of ["campaign", "due"]) await db.campaign.create({ data: { id: id(what), name: mark, organizationId } });
  await db.lead.create({
    data: { id: id("lead"), businessName: mark, phone: phone(10), organizationId, campaignId: id("campaign") },
  });
  // Counted as due, never called.
  const past = new Date(Date.now() - DAY);
  await db.lead.create({
    data: { businessName: mark, phone: phone(11), organizationId, campaignId: id("due"), status: "PENDING_RETRY", nextCallAt: past },
  });
  await db.lead.create({
    data: { businessName: mark, phone: phone(12), organizationId, campaignId: id("due"), status: "PENDING_FOLLOWUP", followUpAt: past },
  });
  await db.callLog.create({ data: { id: id("call"), leadId: id("lead"), duration: 60, status: "COMPLETED", summary: mark, transcript: mark } });
  await db.callScorecard.create({
    data: { id: id("scorecard"), organizationId, callLogId: id("call"), leadId: id("lead"), critique: mark, flaggedForReview: true },
  });
  const dayUtc = new Date(new Date(Date.now() - DAY).setUTCHours(0, 0, 0, 0));
  await db.campaignCostRollup.create({
    data: { id: id("rollup"), organizationId, dayUtc, campaignId: id("campaign"), callsTotal: CALLS[mark.at(-1)] },
  });
  await db.cohortFunnelSnapshot.create({ data: { id: id("funnel"), organizationId, weekStartUtc: new Date(WEEK), cohortKey: mark } });
  await db.coachingDigest.create({
    data: {
      id: id("digest"), organizationId, weekStartUtc: new Date(WEEK), status: "READY", headline: mark,
      insights: { create: [{ kind: "ACTION_ITEM", title: mark, body: mark }] },
    },
  });
  const template = `${run}-template`;
  await db.campaignTemplate.upsert({
    where: { slug: template }, update: {}, create: { slug: template, name: "Template", description: "x", sampleScript: "x" },
  });
  return {
    campaign: id("campaign"), due: id("due"), scorecard: id("scorecard"), digest: id("digest"), colleague: id("colleague"),
    newPhone: phone(99), template, phones: [phone(10), phone(11), phone(12)],
  };
}

const key = (db, name, organizationId, createdById) =>
  db.publicApiKey.create({ data: { id: name, organizationId, name: "k", prefix: "cal_", keyHash: name, createdById } });

const STRAY = "+14155552020";
async function prepare({ db, org, a, b }) {
  // A lead of B's in A's campaign, from before links were checked (CAL-103). It could be called.
  await db.lead.create({ data: { businessName: b.mark, phone: STRAY, organizationId: org.b, campaignId: a.ids.campaign, consentGiven: true } });
  // B's key and Zapier token must outlast a role change at A.
  await key(db, `${b.mark}-key`, org.b, b.ids.user);
  await db.organization.update({ where: { id: org.b }, data: { zapierTriggerToken: `zap_${b.mark}` } });
  // B blocked all of A's numbers.
  for (const phoneNumber of a.ids.phones) await db.blacklist.create({ data: { phoneNumber, organizationId: org.b, reason: b.mark } });
}

async function cases({ check, db, org, a, b, send, assertUntouched, tokenOf }) {
  const get = async (who, route, params) => {
    const { status, text } = await send(who.token, route, { params });
    assert.equal(status, 200, text.slice(0, 200));
    return JSON.parse(text);
  };
  // Answers that hold only numbers can't be searched for B's name.
  await check("counts and sums hold only the customer's own rows", async () => {
    const pending = "GET /api/campaigns/:id/followups/pending";
    assert.equal((await get(b, pending, { id: b.ids.due })).total, 2, "B has nothing due, so A's answer proves nothing");
    assert.equal((await get(a, pending, { id: b.ids.due })).total, 0, "A sees how many of B's calls are due");
    assert.equal((await get(a, pending, { id: a.ids.due })).total, 2, "B's blocked numbers count for A");

    const calls = async (who) => (await get(who, "GET /api/analytics-pro/cost/daily")).items.map((i) => i.calls);
    assert.deepEqual([await calls(a), await calls(b)], [[CALLS.a], [CALLS.b]], "calls per day");

    const own = (await get(a, "GET /api/campaigns")).find((c) => c.id === a.ids.campaign);
    assert.equal(own._count.leads, 1, "a lead of B's is counted in A's campaign");
    await assertUntouched("", "counts and sums");
  });

  await check("a lead of B's in A's campaign isn't called or in the way", async () => {
    const own = { params: { id: a.ids.campaign } };
    // A's own lead has no consent. With B's lead, which has, a run would start.
    const call = await send(a.token, "POST /api/campaigns/:id/call", own);
    assert.equal(call.status, 409, call.text.slice(0, 200));
    const add = await send(a.token, "POST /api/campaigns/:id/import", { ...own, body: { leads: [{ name: "New", phone: STRAY }] } });
    assert.equal(JSON.parse(add.text).count, 1, "taken for a lead that A already has");
    await assertUntouched(call.text + add.text, "A's own campaign");
  });

  await check("a member who isn't an admin sees only their own customer's coaching", async () => {
    const { status, text } = await send(tokenOf(a, a.ids.colleague, "MEMBER"), "GET /api/coaching/digests");
    assert.equal(status, 200, text.slice(0, 200));
    assert.ok(text.includes(a.mark), "the member doesn't see A's digest, so the next line proves nothing");
    await assertUntouched(text, "GET /api/coaching/digests");
  });

  await check("someone who loses the admin role loses their API keys, and only theirs (CAL-077)", async () => {
    const [own, others] = [`${a.mark}-former`, `${a.mark}-other`];
    await db.user.create({ data: { id: own, email: `${own}@example.test`, password: "x", name: a.mark, role: "ADMIN", organizationId: org.a, emailVerified: true } });
    await key(db, own, org.a, own);
    await key(db, others, org.a, a.ids.user);
    await db.organization.update({ where: { id: org.a }, data: { zapierTriggerToken: `zap_${a.mark}` } });

    const { status, text } = await send(a.token, "PATCH /api/settings/team/:userId/role", { params: { userId: own }, body: { role: "MEMBER" } });
    assert.equal(status, 200, text.slice(0, 200));
    const revoked = async (id) => (await db.publicApiKey.findUnique({ where: { id } })).revokedAt !== null;
    assert.deepEqual([await revoked(own), await revoked(others), await revoked(`${b.mark}-key`)], [true, false, false], "revoked keys");
    const token = async (id) => (await db.organization.findUnique({ where: { id } })).zapierTriggerToken;
    assert.deepEqual([await token(org.a), await token(org.b)], [null, `zap_${b.mark}`], "Zapier tokens");
    assert.equal(await db.auditLog.count({ where: { organizationId: org.a, action: "TEAM_ROLE_CHANGED", entityId: own } }), 1);
  });

  await check("two admins who remove each other at the same moment: one stays (CAL-077)", async () => {
    const second = `${a.mark}-second`;
    await db.user.create({ data: { id: second, email: `${second}@example.test`, password: "x", name: a.mark, role: "ADMIN", organizationId: org.a, emailVerified: true } });
    for (let round = 0; round < 10; round++) {
      await db.user.updateMany({ where: { id: { in: [a.ids.user, second] } }, data: { role: "ADMIN", tokenVersion: 0 } });
      const remove = (by, whom) => send(tokenOf(a, by, "ADMIN"), "PATCH /api/settings/team/:userId/role", { params: { userId: whom }, body: { role: "VIEWER" } });
      const statuses = (await Promise.all([remove(a.ids.user, second), remove(second, a.ids.user)])).map((r) => r.status);
      assert.equal(statuses.filter((n) => n === 200).length, 1, `round ${round}: ${statuses}`);
      assert.equal(await db.user.count({ where: { organizationId: org.a, role: "ADMIN" } }), 1, `round ${round}: admins left`);
    }
    // As before, for the checks after this one.
    await db.user.updateMany({ where: { id: a.ids.user }, data: { role: "ADMIN", tokenVersion: 0 } });
    await db.user.update({ where: { id: second }, data: { role: "VIEWER" } });
  });

  await check("A's last admin stays, whoever is admin at B", async () => {
    const { status, text } = await send(a.token, "PATCH /api/settings/team/:userId/role", { params: { userId: a.ids.user }, body: { role: "VIEWER" } });
    assert.equal(status, 400, text.slice(0, 200));
    assert.equal((await db.user.findUnique({ where: { id: a.ids.user } })).role, "ADMIN");
    await assertUntouched(text, "A's last admin");
  });
}

await runIsolationCheck({
  prefix: "campaign-isolation check",
  self: fileURLToPath(import.meta.url),
  service: "campaign-service",
  routes: ROUTES,
  elsewhere: ELSEWHERE,
  unmarked: /progress|pending|cost\/daily|checklist|templates/,
  vendorAnswer: (url) => (url.hostname === "lead.test" ? { success: true, count: 0 } : undefined),
  seed,
  prepare,
  cases,
  cleanUpFirst: async ({ db, run, where }) => {
    await db.callLog.deleteMany({ where: { lead: where } });
    await db.campaignTemplate.deleteMany({ where: { slug: `${run}-template` } });
  },
});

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
  ["PATCH /api/settings/ai-caller", (it) => ({ body: { aiCallerName: "New", aiCallerCompany: "New", aiSystemPrompt: "New", organizationId: it.org } }), 200, 200],
  ["PATCH /api/settings", (it) => ({ body: { onboardingStep: "done", organizationId: it.org } }), 200, 200],
  ["POST /api/settings", () => ({ body: {} }), 410, 410],
  ["PATCH /api/settings/team/:userId/role", (it) => ({ params: { userId: it.user }, body: { role: "ADMIN" } }), NOT_FOUND, 200],
  ["PATCH /api/settings/team/:userId/role", (it) => ({ params: { userId: it.colleague }, body: { role: "VIEWER" } }), NOT_FOUND, 200],
  ["DELETE /api/settings/team/:userId", (it) => ({ params: { userId: it.leaver } }), NOT_FOUND, 200],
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
  await db.user.create({
    data: { id: id("leaver"), email: `${mark}-3@example.test`, password: "x", name: mark, role: "MEMBER", organizationId, emailVerified: true },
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
  await db.coachingDigest.create({
    data: { id: id("own-digest"), organizationId, userId: id("colleague"), weekStartUtc: new Date(WEEK), status: "READY", headline: mark },
  });
  const template = `${run}-template`;
  await db.campaignTemplate.upsert({
    where: { slug: template }, update: {}, create: { slug: template, name: "Template", description: "x", sampleScript: "x" },
  });
  return {
    campaign: id("campaign"), due: id("due"), scorecard: id("scorecard"), digest: id("digest"), colleague: id("colleague"), leaver: id("leaver"),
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

  await check("a member who isn't an admin sees only their own coaching, not the team's (CAL-318)", async () => {
    const { status, text } = await send(tokenOf(a, a.ids.colleague, "MEMBER"), "GET /api/coaching/digests");
    assert.equal(status, 200, text.slice(0, 200));
    assert.deepEqual(JSON.parse(text).items.map((d) => d.userId), [a.ids.colleague]);
    const team = await send(tokenOf(a, a.ids.colleague, "MEMBER"), "GET /api/coaching/digests/:id", { params: { id: a.ids.digest } });
    assert.equal(team.status, 403, team.text.slice(0, 200));
    await assertUntouched(text, "GET /api/coaching/digests");
  });

  await check("someone who loses the admin role loses their API keys, and only theirs (CAL-077)", async () => {
    const [own, others] = [`${a.mark}-former`, `${a.mark}-other`];
    await db.user.create({ data: { id: own, email: `${own}@example.test`, password: "x", name: a.mark, role: "ADMIN", organizationId: org.a, emailVerified: true } });
    await key(db, own, org.a, own);
    await key(db, others, org.a, a.ids.user);
    await db.organization.update({ where: { id: org.a }, data: { zapierTriggerToken: `zap_${a.mark}` } });

    for (const by of [own, a.ids.user]) {
      await db.teamInvitation.create({
        data: { organizationId: org.a, invitedById: by, email: `${by}-i@example.test`, role: "MEMBER", tokenHash: `${by}-invited`, expiresAt: new Date(Date.now() + DAY) },
      });
    }

    const { status, text } = await send(a.token, "PATCH /api/settings/team/:userId/role", { params: { userId: own }, body: { role: "MEMBER" } });
    assert.equal(status, 200, text.slice(0, 200));
    const invited = await db.teamInvitation.findMany({ where: { tokenHash: { in: [`${own}-invited`, `${a.ids.user}-invited`] } } });
    assert.deepEqual(invited.map((i) => i.invitedById), [a.ids.user], "their invitations are withdrawn, others' stay (CAL-259)");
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

  await check("removing an admin ends their access and moves their open work; B's stays (CAL-259)", async () => {
    const gone = `${a.mark}-gone`;
    const email = `${gone}@example.test`;
    const user = { name: a.mark, password: "x", emailVerified: true };
    const signIns = {
      verifyToken: `${gone}-verify`, verifyTokenExp: new Date(Date.now() + DAY), twoFASecret: "x", twoFAEnabled: true,
      twoFARecoveryCodes: ["x"], ssoProvider: "x", ssoSubject: gone,
    };
    await db.user.create({ data: { ...user, ...signIns, id: gone, email, role: "ADMIN", organizationId: org.a } });
    await key(db, gone, org.a, gone);
    await db.passwordResetToken.create({ data: { userId: gone, token: `${gone}-reset`, expiresAt: new Date(Date.now() + DAY) } });
    await db.organization.update({ where: { id: org.a }, data: { zapierTriggerToken: `zap_${a.mark}` } });
    const invite = (organizationId, invitedById, n) =>
      db.teamInvitation.create({
        data: { organizationId, invitedById, email: `${gone}-${n}@example.test`, role: "MEMBER", tokenHash: `${gone}-${n}`, expiresAt: new Date(Date.now() + DAY) },
      });
    await invite(org.a, gone, "theirs");
    await invite(org.a, a.ids.user, "others");
    // The same person's id on rows of B's, from before links were checked: not A's to move.
    const work = async (organizationId, prefix) => {
      const row = { organizationId, title: prefix, assignedToId: gone };
      await db.contact.create({ data: { id: `${prefix}-contact`, organizationId, businessName: prefix, phone: `${prefix}-phone`, ownerId: gone } });
      await db.task.create({ data: { ...row, id: `${prefix}-open` } });
      await db.task.create({ data: { ...row, id: `${prefix}-done`, completed: true } });
      const deal = { ...row, ownerId: gone, contactId: `${prefix}-contact` };
      await db.deal.create({ data: { ...deal, id: `${prefix}-open` } });
      await db.deal.create({ data: { ...deal, id: `${prefix}-won`, stage: "WON" } });
      await db.lead.create({
        data: { id: `${prefix}-lead`, businessName: prefix, organizationId, campaignId: organizationId === org.a ? a.ids.campaign : b.ids.campaign, assignedToId: gone },
      });
    };
    const [mine, theirs] = [`${a.mark}-work`, `${b.mark}-work`];
    await work(org.a, mine);
    await work(org.b, theirs);
    await db.note.create({ data: { id: `${gone}-note`, content: a.mark, authorId: gone, contactId: `${mine}-contact`, organizationId: org.a } });

    const old = tokenOf(a, gone, "ADMIN");
    assert.equal((await send(old, "GET /api/settings/team")).status, 200, "the admin can't sign in, so the 401 below proves nothing");
    const { status, text } = await send(a.token, "DELETE /api/settings/team/:userId", { params: { userId: gone } });
    assert.equal(status, 200, text.slice(0, 200));
    assert.deepEqual(JSON.parse(text).moved, { tasks: 1, deals: 1, leads: 1, contacts: 1 });
    assert.equal((await send(old, "GET /api/settings/team")).status, 401, "the old session");

    const row = await db.user.findUnique({ where: { id: gone } });
    assert.ok(row.deletedAt && row.name === a.mark && row.role === "VIEWER" && !row.emailVerified && row.password !== "x");
    assert.match(row.email, /^removed\+/);
    const none = { verifyToken: null, verifyTokenExp: null, twoFASecret: null, twoFAEnabled: false, twoFARecoveryCodes: [], ssoProvider: null, ssoSubject: null };
    assert.deepEqual(Object.fromEntries(Object.keys(none).map((k) => [k, row[k]])), none, "other ways to sign in");
    const team = (await get(a, "GET /api/settings/team")).map((u) => u.id);
    assert.ok(team.includes(a.ids.user) && !team.includes(gone), "the list");
    assert.equal(await db.passwordResetToken.count({ where: { userId: gone } }), 0, "reset links");
    assert.ok((await db.publicApiKey.findUnique({ where: { id: gone } })).revokedAt, "their key");
    assert.equal((await db.publicApiKey.findUnique({ where: { id: `${b.mark}-key` } })).revokedAt, null, "B's key");
    const token = async (id) => (await db.organization.findUnique({ where: { id } })).zapierTriggerToken;
    assert.deepEqual([await token(org.a), await token(org.b)], [null, `zap_${b.mark}`], "Zapier tokens");
    const open = await db.teamInvitation.findMany({ where: { tokenHash: { startsWith: gone } } });
    assert.deepEqual(open.map((i) => i.tokenHash), [`${gone}-others`], "invitations");

    const holders = async (prefix) => {
      const of = (model, what) => db[model].findUnique({ where: { id: `${prefix}-${what}` } });
      const [task, done, deal, won, lead, contact] = await Promise.all([
        of("task", "open"), of("task", "done"), of("deal", "open"), of("deal", "won"), of("lead", "lead"), of("contact", "contact"),
      ]);
      return [task.assignedToId, deal.assignedToId, deal.ownerId, lead.assignedToId, contact.ownerId, done.assignedToId, won.assignedToId, won.ownerId];
    };
    const me = a.ids.user;
    assert.deepEqual(await holders(mine), [me, me, me, me, me, gone, gone, gone], "A's work");
    assert.deepEqual(await holders(theirs), Array(8).fill(gone), "B's rows");
    const note = await db.note.findUnique({ where: { id: `${gone}-note` }, include: { author: true } });
    assert.equal(note.author.name, a.mark, "the note's author");
    assert.equal(await db.auditLog.count({ where: { organizationId: org.a, action: "TEAM_MEMBER_REMOVED", entityId: gone } }), 1);

    assert.equal((await send(a.token, "DELETE /api/settings/team/:userId", { params: { userId: gone } })).status, 404, "a second time");
    await db.user.create({ data: { ...user, id: `${gone}-new`, email, organizationId: org.b, name: b.mark } });
    await db.user.delete({ where: { id: `${gone}-new` } });
    for (const model of ["note", "task", "deal", "lead"]) await db[model].deleteMany({ where: { id: { startsWith: theirs } } });
    await db.contact.delete({ where: { id: `${theirs}-contact` } });
  });

  await check("two admins who remove each other, or one removes and the other demotes: one stays (CAL-259)", async () => {
    for (let round = 0; round < 10; round++) {
      const rival = `${a.mark}-rival${round}`;
      await db.user.create({ data: { id: rival, email: `${rival}@example.test`, password: "x", name: a.mark, role: "ADMIN", organizationId: org.a, emailVerified: true } });
      const remove = (by, whom) => send(tokenOf(a, by, "ADMIN"), "DELETE /api/settings/team/:userId", { params: { userId: whom } });
      const demote = (by, whom) => send(tokenOf(a, by, "ADMIN"), "PATCH /api/settings/team/:userId/role", { params: { userId: whom }, body: { role: "VIEWER" } });
      const statuses = (await Promise.all([remove(a.ids.user, rival), (round % 2 ? demote : remove)(rival, a.ids.user)])).map((r) => r.status);
      assert.equal(statuses.filter((n) => n === 200).length, 1, `round ${round}: ${statuses}`);
      assert.equal(await db.user.count({ where: { organizationId: org.a, role: "ADMIN", deletedAt: null } }), 1, `round ${round}: admins left`);
      // As before, for the next round.
      await db.user.update({
        where: { id: a.ids.user },
        data: { role: "ADMIN", tokenVersion: 0, deletedAt: null, emailVerified: true },
      });
      await db.user.update({ where: { id: rival }, data: { role: "VIEWER", deletedAt: new Date() } });
    }
  });

  await check("nobody removes themselves, and only an admin removes others (CAL-259)", async () => {
    const route = "DELETE /api/settings/team/:userId";
    assert.equal((await send(a.token, route, { params: { userId: a.ids.user } })).status, 400);
    const member = `${a.mark}-member`;
    await db.user.create({ data: { id: member, email: `${member}@example.test`, password: "x", name: a.mark, role: "MEMBER", organizationId: org.a, emailVerified: true } });
    assert.equal((await send(tokenOf(a, member, "MEMBER"), route, { params: { userId: a.ids.user } })).status, 403);
    assert.equal(await db.user.count({ where: { id: { in: [a.ids.user, member] }, deletedAt: null } }), 2);
  });

  await check("reports count the meetings that a call booked itself, without cancelled ones or B's (CAL-230)", async () => {
    const workers = new URL("../../services/campaign-service/dist/workers/", import.meta.url);
    const { costRollupWorker } = (await import(new URL("costRollupWorker.js", workers))).default;
    const { cohortFunnelWorker } = (await import(new URL("cohortFunnelWorker.js", workers))).default;
    const midnight = new Date().setUTCHours(0, 0, 0, 0);
    const monday = midnight - ((new Date().getUTCDay() + 6) % 7) * DAY;
    const lead = await db.lead.findFirstOrThrow({ where: { organizationId: org.a } });
    // Nothing else has this area code.
    for (const [area, createdAt] of [["901", new Date(midnight - DAY / 2)], ["902", new Date(monday - 3.5 * DAY)]]) {
      for (const [n, organizationId, status] of [[1, org.a, "CONFIRMED"], [2, org.a, "CANCELED"], [3, org.b, "CONFIRMED"], [4, null, ""]]) {
        const vapiCallId = `${a.mark}-${area}-${n}`;
        await db.callLog.create({ data: { leadId: lead.id, vapiCallId, outboundAreaCode: area, status: "COMPLETED", duration: 60, createdAt } });
        if (organizationId) await db.calendarBooking.create({ data: { organizationId, bookedByCallId: vapiCallId, startAt: new Date(), endAt: new Date(), status } });
      }
    }
    await costRollupWorker({});
    await cohortFunnelWorker({});
    const cost = await db.campaignCostRollup.findMany({ where: { organizationId: org.a, areaCode: "901" } });
    assert.deepEqual(cost.map((row) => [row.callsTotal, row.callsBooked]), [[4, 1]]);
    const funnel = await db.cohortFunnelSnapshot.findMany({ where: { organizationId: org.a, areaCode: "902" } });
    assert.deepEqual(funnel.map((row) => [row.dialed, row.booked, row.won]), [[4, 1, 0]]);
    await db.calendarBooking.deleteMany({ where: { bookedByCallId: { startsWith: `${a.mark}-90` } } });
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

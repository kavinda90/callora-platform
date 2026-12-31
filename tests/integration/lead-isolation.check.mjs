// CAL-249 real-database check: one customer can't read or change another customer's
// leads, buying signals or blacklist, signed in or with an API key. Calls every such route
// of the built lead-service app; how it works is in _isolation.mjs.
//
//   DATABASE_URL=postgresql://...@localhost:5432/... \
//     node tests/integration/lead-isolation.check.mjs
//
// Run by the `migrations` job in .github/workflows/ci.yml. It asks no vendor.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { NOT_FOUND, runIsolationCheck } from "./_isolation.mjs";

const lead = (it) => ({ params: { id: it.lead } });

const ROUTES = [
  ["GET /api/leads", () => ({}), 200, 200],
  ["GET /api/leads", () => ({ query: { status: "NEW,PENDING_RETRY" } }), 200, 200],
  ["GET /api/leads/:id", lead, NOT_FOUND, 200],
  ["GET /api/leads/:id/intel", lead, NOT_FOUND, 200],
  ["GET /api/leads/:id/intent", lead, 200, 200],
  ["GET /api/blacklist", () => ({}), 200, 200],
  ["GET /api/v1/contacts", () => ({}), 200, 200],
  ["GET /api/v1/leads", () => ({}), 200, 200],
  ["GET /api/v1/deals", () => ({}), 200, 200],
  // The page after a row of B's, then the one after the caller's own newest row.
  ["GET /api/v1/contacts", (it) => ({ query: { cursor: it.contact2 } }), 200, 200],
  ["GET /api/v1/leads", (it) => ({ query: { cursor: it.lead2 } }), 200, 200],
  ["GET /api/v1/deals", (it) => ({ query: { cursor: it.deal2 } }), 200, 200],
  ["GET /api/v1/contacts", (_it, own) => ({ query: { cursor: own.contact2 } }), 200, 200],
  ["GET /api/v1/leads", (_it, own) => ({ query: { cursor: own.lead2 } }), 200, 200],
  ["GET /api/v1/deals", (_it, own) => ({ query: { cursor: own.deal2 } }), 200, 200],

  ["POST /api/leads/:id/intent", (it) => ({ ...lead(it), body: { kind: "FORM_FILL", organizationId: it.org } }), NOT_FOUND, 201],
  ["POST /api/leads/:id/intent", (it, own) => ({ ...lead(own), body: { kind: "FORM_FILL", organizationId: it.org } }), 201, 201],
  ["POST /api/leads/:id/enrich", lead, NOT_FOUND, 200],
  ["PATCH /api/leads/:id/schedule-followup", (it) => ({ ...lead(it), body: { type: "PENDING_RETRY", scheduledAt: "2030-01-01T00:00:00Z" } }), NOT_FOUND, 200],
  // B has blocked this number already; that is no reason for A.
  ["POST /api/blacklist", (it) => ({ body: { phoneNumber: it.blockedPhone, organizationId: it.org } }), 201, 400],
  ["DELETE /api/blacklist/:id", (it) => ({ params: { id: it.blacklist } }), NOT_FOUND, 200],
];

const ELSEWHERE = {
  "GET /health": "no data",
  "POST /internal/qualify": "internal: the caller names the organisation",
  "POST /internal/scrape": "internal: the caller names the organisation",
};

const PEPPER = "isolation-check-pepper";
const apiKey = (mark) => `cal_${mark}`;
let madePlan = null;

async function seed({ db, organizationId, mark, id, phone }) {
  let plan = await db.plan.findFirst();
  if (!plan) {
    plan = madePlan = await db.plan.create({
      data: { tier: "STARTER", name: "x", stripePriceId: `price_${mark}`, monthlyCallQuota: 1000, monthlyLeadQuota: 1000, seatLimit: 5, priceCents: 0 },
    });
  }
  await db.subscription.create({ data: { organizationId, planId: plan.id, status: "ACTIVE" } });
  await db.publicApiKey.create({
    data: { organizationId, name: mark, prefix: "cal_", keyHash: createHash("sha256").update(apiKey(mark) + PEPPER).digest("hex") },
  });
  await db.campaign.create({ data: { id: id("campaign"), name: mark, prompt: mark, organizationId } });
  // Two of each: the older one is on the page after the newer one.
  for (const [n, nr] of ["", "2"].entries()) {
    const createdAt = new Date(Date.now() - (2 - n) * 36e5);
    await db.contact.create({ data: { id: id(`contact${nr}`), businessName: mark, phone: phone(n), organizationId, createdAt } });
    await db.lead.create({
      data: { id: id(`lead${nr}`), businessName: mark, phone: phone(10 + n), organizationId, campaignId: id("campaign"), contactId: id("contact"), createdAt },
    });
    await db.deal.create({ data: { id: id(`deal${nr}`), title: mark, organizationId, contactId: id("contact"), createdAt } });
  }
  await db.leadIntentEvent.create({ data: { leadId: id("lead"), organizationId, kind: "FORM_FILL", metadata: { mark } } });
  await db.blacklist.create({ data: { id: id("blacklist"), phoneNumber: phone(50), reason: mark, organizationId } });
  // Only B has enough answered calls to know its best hour.
  if (mark.endsWith("b")) {
    const at = new Date(Date.now() - 7 * 864e5);
    await db.callLog.createMany({
      data: Array.from({ length: 20 }, () => ({ leadId: id("lead"), duration: 90, status: "COMPLETED", summary: mark, createdAt: at })),
    });
  }
  return {
    campaign: id("campaign"), lead: id("lead"), lead2: id("lead2"), contact2: id("contact2"), deal2: id("deal2"),
    blacklist: id("blacklist"), blockedPhone: phone(50),
  };
}

async function cases({ check, db, org, a, b, send, assertUntouched }) {
  await check("an API key opens only its own customer's data", async () => {
    for (const [route, other] of [["GET /api/v1/contacts", b.ids.contact2], ["GET /api/v1/leads", b.ids.lead2], ["GET /api/v1/deals", b.ids.deal2]]) {
      const own = await send(apiKey(a.mark), route);
      assert.equal(own.status, 200, own.text.slice(0, 200));
      assert.ok(own.text.includes(a.mark), "A's key doesn't show A's own rows, so the next line proves nothing");
      const after = await send(apiKey(a.mark), route, { query: { cursor: other, organizationId: org.b } });
      await assertUntouched(own.text + after.text, route);
    }
  });

  await check("a key stops when its creator is no longer an admin (CAL-077)", async () => {
    await db.publicApiKey.updateMany({ where: { organizationId: org.a }, data: { createdById: a.ids.user } });
    assert.equal((await send(apiKey(a.mark), "GET /api/v1/leads")).status, 200, "an admin's key doesn't work, so the next line proves nothing");
    await db.user.update({ where: { id: a.ids.user }, data: { role: "MEMBER" } });
    const { status, text } = await send(apiKey(a.mark), "GET /api/v1/leads");
    await db.user.update({ where: { id: a.ids.user }, data: { role: "ADMIN" } });
    assert.equal(status, 401, text.slice(0, 200));
  });

  await check("a revoked API key opens nothing", async () => {
    await db.publicApiKey.updateMany({ where: { organizationId: org.a }, data: { revokedAt: new Date() } });
    const { status, text } = await send(apiKey(a.mark), "GET /api/v1/leads");
    assert.equal(status, 401, text.slice(0, 200));
    await assertUntouched(text, "a revoked key");
  });

  await check("a meeting booked in a first call gets one deal, and none in a deleted organisation (CAL-230)", async () => {
    const { linkContact } = createRequire(import.meta.url)("../../services/lead-service/dist/services/leadContact.js");
    const booked = async (phone) => {
      const lead = await db.lead.create({
        data: { businessName: "Booked", phone, organizationId: org.a, campaignId: a.ids.campaign, status: "QUALIFIED" },
      });
      const at = new Date("2030-01-01T10:00:00Z");
      const booking = await db.calendarBooking.create({ data: { organizationId: org.a, leadId: lead.id, startAt: at, endAt: at } });
      return { lead, booking };
    };
    const deals = (contactId) => db.deal.findMany({ where: { contactId }, select: { id: true, organizationId: true } });
    const contactOf = async (lead) => (await db.lead.findUnique({ where: { id: lead.id } })).contactId;

    const one = await booked("+14155552031");
    await linkContact(one.lead.id, org.b);
    assert.equal(await contactOf(one.lead), null, "another customer linked A's lead");
    await Promise.all([linkContact(one.lead.id, org.a), linkContact(one.lead.id, org.a)]);
    const { dealId } = await db.calendarBooking.findUnique({ where: { id: one.booking.id } });
    assert.ok(dealId);
    assert.deepEqual(await deals(await contactOf(one.lead)), [{ id: dealId, organizationId: org.a }]);

    // The contact is there already, so only the deal's own check sees the deletion.
    const two = await booked("+14155552032");
    const contact = await db.contact.create({ data: { businessName: "Booked", phone: "+14155552032", organizationId: org.a } });
    await db.organization.update({ where: { id: org.a }, data: { gdprDeletedAt: new Date() } });
    try {
      await linkContact(two.lead.id, org.a);
      assert.equal(await contactOf(two.lead), contact.id, "the lead wasn't linked, so the next line proves nothing");
      assert.deepEqual(await deals(contact.id), []);
    } finally {
      await db.organization.update({ where: { id: org.a }, data: { gdprDeletedAt: null } });
    }
  });

  await check("A's lead with an old link to B's campaign: the campaign stays hidden", async () => {
    const old = await db.lead.create({
      data: { businessName: "Old", phone: "+14155552021", organizationId: org.a, campaignId: b.ids.campaign },
    });
    const params = { id: old.id };
    try {
      const list = JSON.parse((await send(a.token, "GET /api/leads")).text);
      const one = JSON.parse((await send(a.token, "GET /api/leads/:id", { params })).text);
      const body = { type: "PENDING_FOLLOWUP", scheduledAt: "2030-01-01T00:00:00Z" };
      const changed = JSON.parse((await send(a.token, "PATCH /api/leads/:id/schedule-followup", { params, body })).text);
      assert.deepEqual([list.find((l) => l.id === old.id), one, changed].map((l) => [l.id, l.campaign]), Array(3).fill([old.id, null]));
      // CAL-275: an opt-out isn't replaced by a follow-up.
      await db.lead.update({ where: { id: old.id }, data: { doNotCall: true, status: "DO_NOT_CALL", followUpAt: null } });
      const refused = await send(a.token, "PATCH /api/leads/:id/schedule-followup", { params, body });
      const { status, followUpAt } = await db.lead.findUnique({ where: { id: old.id } });
      assert.deepEqual([refused.status, JSON.parse(refused.text).error, status, followUpAt], [409, "DO_NOT_CALL", "DO_NOT_CALL", null]);
      // Either of the two marks is enough.
      for (const data of [{ doNotCall: true, status: "NEW" }, { doNotCall: false, status: "DO_NOT_CALL" }]) {
        await db.lead.update({ where: { id: old.id }, data });
        assert.equal((await send(a.token, "PATCH /api/leads/:id/schedule-followup", { params, body })).status, 409, JSON.stringify(data));
      }
      // They ask while the follow-up waits for the row: the opt-out stays.
      await db.lead.update({ where: { id: old.id }, data: { doNotCall: false, status: "NEW" } });
      let waiting;
      await db.$transaction(async (tx) => {
        await tx.lead.update({ where: { id: old.id }, data: { doNotCall: true, status: "DO_NOT_CALL" } });
        waiting = send(a.token, "PATCH /api/leads/:id/schedule-followup", { params, body });
        await new Promise((r) => setTimeout(r, 400));
      });
      assert.equal((await waiting).status, 409, "asked in the same moment");
      assert.equal((await db.lead.findUnique({ where: { id: old.id } })).status, "DO_NOT_CALL");
      assert.equal(list.find((l) => l.id === a.ids.lead).campaign.id, a.ids.campaign, "A's own campaign is still shown");
    } finally {
      await db.lead.delete({ where: { id: old.id } });
    }
  });

  await check("B's calls don't decide when A's leads are called", async () => {
    const best = async (who) => JSON.parse((await send(who.token, "POST /api/leads/:id/enrich", lead(who.ids))).text).bestTime.source;
    assert.deepEqual([await best(b), await best(a)], ["learned", "default"]);
  });
}

await runIsolationCheck({
  prefix: "lead-isolation check",
  self: fileURLToPath(import.meta.url),
  service: "lead-service",
  env: { DNC_HASH_PEPPER: PEPPER },
  routes: ROUTES,
  elsewhere: ELSEWHERE,
  // The spending check before a lead score. There is no key, so Gemini isn't asked.
  vendorAnswer: (url) => (url.hostname === "billing.test" ? { ok: true } : undefined),
  unmarked: /^$/,
  seed,
  cases,
  cleanUpFirst: async ({ db, where }) => {
    await db.callLog.deleteMany({ where: { lead: where } });
    await db.subscription.deleteMany({ where });
    if (madePlan) await db.plan.delete({ where: { id: madePlan.id } });
  },
});

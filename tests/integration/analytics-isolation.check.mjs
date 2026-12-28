// CAL-249 real-database check: a customer's statistics hold nothing of another
// customer's. Calls every signed-in route of the built analytics-service app; how it
// works is in _isolation.mjs.
//
//   DATABASE_URL=postgresql://...@localhost:5432/... \
//     node tests/integration/analytics-isolation.check.mjs
//
// Run by the `migrations` job in .github/workflows/ci.yml.

import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { runIsolationCheck } from "./_isolation.mjs";

const ROUTES = [
  ["GET /api/stats/activity", () => ({}), 200, 200],
  ["GET /api/stats", () => ({}), 200, 200],
  ["GET /api/analytics", () => ({}), 200, 200],
];

async function seed({ db, organizationId, mark, id, phone }) {
  await db.campaign.create({ data: { id: id("campaign"), name: `${mark} campaign`, organizationId } });
  await db.lead.create({
    data: {
      id: id("lead"), businessName: mark, phone: phone(1), status: "QUALIFIED", organizationId, campaignId: id("campaign"),
      calls: { create: [{ duration: 60, status: "COMPLETED" }] },
    },
  });
  await db.contact.create({ data: { businessName: mark, phone: phone(2), email: `${mark}@example.test`, organizationId } });
  return { campaign: id("campaign") };
}

/** A lead of B's that an old wrong link put into A's campaign (CAL-120), with a call. */
const prepare = ({ db, org, a, b }) =>
  db.lead.create({
    data: {
      businessName: b.mark, phone: "+14155552999", organizationId: org.b, campaignId: a.ids.campaign,
      calls: { create: [{ duration: 600, status: "FAILED" }] },
    },
  });

/** Numbers name nobody, so they are compared. */
async function cases({ check, org, a, b, send }) {
  const campaign = (who) => ({
    id: who.ids.campaign, name: `${who.mark} campaign`, status: "DRAFT",
    totalCalls: 1, qualifiedLeads: 1, totalLeads: 1, conversionRate: 100, avgDuration: 60,
  });
  const read = async (who, route) => JSON.parse((await send(who.token, route, { query: { organizationId: who === a ? org.b : org.a } })).text);

  await check("everything is counted for the caller only", async () => {
    assert.deepEqual(await read(a, "GET /api/stats"), { campaignCount: 1, leadCount: 1, qualifiedCount: 1, callCount: 1 });
    assert.deepEqual(await read(b, "GET /api/stats"), { campaignCount: 1, leadCount: 2, qualifiedCount: 1, callCount: 2 });

    const { callVolume, ...rest } = await read(a, "GET /api/analytics");
    assert.deepEqual(rest, {
      outcomeDistribution: [{ status: "COMPLETED", count: 1 }],
      funnel: { total: 1, called: 1, qualified: 1 },
      campaigns: [campaign(a)],
      avgCallDuration: 60,
    });
    assert.deepEqual(callVolume.map(({ count }) => count), [1]);
  });
}

await runIsolationCheck({
  prefix: "analytics-isolation check",
  self: fileURLToPath(import.meta.url),
  service: "analytics-service",
  routes: ROUTES,
  elsewhere: { "GET /health": "no data" },
  unmarked: /stats$/,
  seed,
  prepare,
  cases,
  cleanUpFirst: ({ db, where }) => db.callLog.deleteMany({ where: { lead: where } }),
});

// CAL-249 real-database check: one customer can't see or change another customer's
// account, onboarding, API keys or audit log. Calls every signed-in route of the built
// auth-service app; how it works is in _isolation.mjs.
//
//   DATABASE_URL=postgresql://...@localhost:5432/... \
//     node tests/integration/auth-isolation.check.mjs
//
// Run by the `migrations` job in .github/workflows/ci.yml. calling-service is a
// stand-in: no phone number is bought.

import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { NOT_FOUND, runIsolationCheck } from "./_isolation.mjs";

const PROMPT = "You call businesses for us, politely, and ask for their opening hours.";
const PROFILE = { aiCallerName: "New", aiCallerCompany: "New", aiSystemPrompt: PROMPT };

const ROUTES = [
  ["GET /api/auth/me", () => ({}), 200, 200],
  ["POST /api/auth/resend-verify", (it) => ({ body: { userId: it.user } }), 200, 200],
  ["GET /api/me/billing-mode", () => ({}), 200, 200],
  ["GET /api/me/status", () => ({}), 200, 200],
  ["GET /api/me/provisioning-status", () => ({}), 200, 200],
  ["GET /api/audit-log", () => ({}), 200, 200],
  ["GET /api/audit-log", (it) => ({ query: { cursor: it.audit2 } }), 200, 200],
  ["GET /api/audit-log", (_it, own) => ({ query: { cursor: own.audit2 } }), 200, 200],
  ["GET /api/audit-log", (it) => ({ query: { entity: "Lead", action: "x", targetOrganizationId: it.org } }), 200, 200],
  ["GET /api/developer/keys", () => ({}), 200, 200],

  ["PATCH /api/me/business-profile", (it) => ({ body: { ...PROFILE, organizationId: it.org } }), 200, 200],
  // A's setup hasn't started and B's has failed, so each answer shows whose was read.
  ["POST /api/me/provisioning/start", (it) => ({ body: { organizationId: it.org } }), 200, 409],
  ["POST /api/me/provisioning/retry", (it) => ({ body: { organizationId: it.org } }), 409, 200],
  ["POST /api/developer/keys", (it) => ({ body: { name: "New", organizationId: it.org } }), 201, 201],
  ["DELETE /api/developer/keys/:id", (it) => ({ params: { id: it.key } }), NOT_FOUND, 204],
];

const OPEN = "no session: this is how one is made";
const ELSEWHERE = {
  "GET /health": "no data",
  "POST /api/auth/register": OPEN,
  "POST /api/auth/login": OPEN,
  "POST /api/auth/verify-email": OPEN,
  "POST /api/auth/resend-verification": OPEN,
  "POST /api/auth/forgot-password": OPEN,
  "POST /api/auth/reset-password": OPEN,
};

async function seed({ db, organizationId, mark, id }) {
  const failed = mark.endsWith("b");
  await db.organization.update({
    where: { id: organizationId },
    // Without a prompt, A couldn't start its setup from B's row.
    data: { onboardingStep: mark, ...(failed ? { billingMode: "BYOK" } : { aiSystemPrompt: PROMPT, billingMode: "PAYG" }) },
  });
  await db.creditLedger.create({ data: { organizationId, balanceCents: failed ? 222_222 : 111_111 } });
  await db.tenantProvisioning.create({
    data: { organizationId, status: failed ? "FAILED" : "PENDING", failureReason: failed ? mark : null, defaultPaymentMethodId: id("card") },
  });
  await db.dunningState.create({ data: { organizationId, invoiceId: id("invoice"), nextActionAt: new Date() } });
  await db.publicApiKey.create({ data: { id: id("key"), organizationId, name: mark, keyHash: id("hash"), prefix: "cal_x" } });
  await db.passwordResetToken.create({ data: { userId: id("user"), token: id("reset"), expiresAt: new Date() } });
  // The cursor must look like a cuid.
  const audit = (n) => `c${mark}${n}`;
  for (const n of [1, 2]) {
    await db.auditLog.create({
      data: {
        id: audit(n), actorType: "TENANT_USER", actorId: id("user"), organizationId, targetOrganizationId: organizationId,
        action: "x", entity: "Lead", createdAt: new Date(Date.now() - (3 - n) * 36e5),
      },
    });
  }
  return { key: id("key"), audit2: audit(2) };
}

async function cases({ check, db, org, a, b, send, assertUntouched }) {
  await check("billing mode and balance are the caller's own", async () => {
    const read = async (path) => JSON.parse((await send(a.token, `GET /api/me/${path}`, { query: { organizationId: org.b } })).text);
    assert.deepEqual(await read("billing-mode"), { billingMode: "PAYG" });
    assert.equal((await read("status")).balanceCents, 111_111);
  });

  await check("trying a failed setup again leaves B's failed one alone", async () => {
    const status = (value) => db.tenantProvisioning.update({ where: { organizationId: org.a }, data: { status: value } });
    await status("FAILED");
    const { status: answer, text } = await send(a.token, "POST /api/me/provisioning/retry", { body: {} });
    assert.equal(answer, 200, text);
    await assertUntouched(text, "provisioning/retry");
    await status("PENDING");
  });

  await check("a customer's audit log shows its new API keys, and nobody else's", async () => {
    const { text } = await send(a.token, "POST /api/developer/keys", { body: { name: "New" } });
    const { id } = JSON.parse(text);
    const log = async (who) => (await send(who.token, "GET /api/audit-log", { query: { entity: "PublicApiKey" } })).text;
    const own = await log(a);
    assert.ok(own.includes(id), own);
    // Neither the key nor its hash: every member reads this log.
    const row = await db.auditLog.findFirst({ where: { entityId: id } });
    assert.deepEqual(row.metadata, { name: "New", scopes: ["read"] });
    assert.ok(!(await log(b)).includes(id));
    await assertUntouched(own, "audit-log");
  });
}

await runIsolationCheck({
  prefix: "auth-isolation check",
  self: fileURLToPath(import.meta.url),
  service: "auth-service",
  env: { DNC_HASH_PEPPER: "isolation-check-pepper" },
  routes: ROUTES,
  elsewhere: ELSEWHERE,
  unmarked: /billing-mode/,
  vendorAnswer: (url) => url.href === "http://calling.test/internal/numbers/provision" && { jobId: "job" },
  seed,
  cases,
});

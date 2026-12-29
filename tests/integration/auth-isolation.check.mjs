// CAL-249 real-database check: one customer can't see or change another customer's
// account, onboarding, API keys or audit log. Calls every signed-in route of the built
// auth-service app; how it works is in _isolation.mjs.
//
//   DATABASE_URL=postgresql://...@localhost:5432/... \
//     node tests/integration/auth-isolation.check.mjs
//
// Run by the `migrations` job in .github/workflows/ci.yml. calling-service and
// notification-service are stand-ins: no phone number is bought and no email is sent.

import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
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

  ["GET /api/auth/invitations", () => ({}), 200, 200],
  ["POST /api/auth/invitations", (it, own) => ({ body: { email: `${own.key}-new@example.test`, role: "MEMBER", organizationId: it.org, invitedById: it.user } }), 201, 201],
  ["POST /api/auth/invitations/:id/resend", (it) => ({ params: { id: it.invitation } }), NOT_FOUND, 200],
  ["DELETE /api/auth/invitations/:id", (it) => ({ params: { id: it.invitation } }), NOT_FOUND, 200],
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
  "POST /api/auth/invitations/preview": "no session: the link is the proof; among the cases below",
  "POST /api/auth/invitations/accept": "no session: the link is the proof; among the cases below",
};

const DAY = 864e5;
const PASSWORD = "Invited-Person-7";
const sha256 = (text) => createHash("sha256").update(text).digest("hex");
let plan;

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
  plan ??= await db.plan.create({
    data: { tier: "ENTERPRISE", name: "seats", stripePriceId: id("price"), monthlyCallQuota: 1, monthlyLeadQuota: 1, seatLimit: 50, priceCents: 1 },
  });
  await db.subscription.create({ data: { organizationId, planId: plan.id, status: "ACTIVE" } });
  await db.teamInvitation.create({
    data: {
      id: id("invitation"), organizationId, email: `${mark}-invited@example.test`, role: "MEMBER", tokenHash: id("invitation-hash"),
      invitedById: id("user"), expiresAt: new Date(Date.now() + DAY),
    },
  });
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
  return { key: id("key"), audit2: audit(2), invitation: id("invitation") };
}

async function cases({ check, db, org, a, b, send, vendor, assertUntouched, tokenOf }) {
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

  // Invitations to A's team (CAL-259). Made here, so that the link is known.
  const INVITE = "POST /api/auth/invitations";
  const post = async (what, body) => {
    const { status, text } = await send(null, `POST /api/auth/invitations/${what}`, { body });
    return { status, body: JSON.parse(text) };
  };
  const accept = (token, more = {}) => post("accept", { token, name: "New Person", password: PASSWORD, ...more });
  let made = 0;
  async function invited(fields = {}) {
    const token = randomBytes(32).toString("hex");
    const email = `${a.mark}-i${++made}@example.test`;
    const row = await db.teamInvitation.create({
      data: { organizationId: org.a, email, role: "MEMBER", tokenHash: sha256(token), invitedById: a.ids.user, expiresAt: new Date(Date.now() + DAY), ...fields },
    });
    return { token, id: row.id, email: row.email };
  }
  const byEmail = (email) => db.user.findUnique({ where: { email } });
  const stillThere = (id) => db.teamInvitation.count({ where: { id } });
  const seats = (n) => db.plan.update({ where: { id: plan.id }, data: { seatLimit: n } });
  /** Removes what a case made in A's team. */
  const tidy = async () => {
    await db.user.deleteMany({ where: { organizationId: org.a, id: { not: a.ids.user } } });
    await db.teamInvitation.deleteMany({ where: { organizationId: org.a, id: { not: a.ids.invitation } } });
    await db.auditLog.deleteMany({ where: { organizationId: org.a, action: { startsWith: "TEAM_" } } });
    await seats(50);
  };

  await check("an invitation makes a confirmed user of its organisation, role and address, whatever the request says", async () => {
    const { token, id, email } = await invited();
    const seen = await post("preview", { token });
    assert.deepEqual(seen, { status: 200, body: { email, role: "MEMBER", organizationName: `${a.mark} name` } });
    const other = { organizationId: org.b, email: `${b.mark}-x@example.test`, role: "ADMIN", emailVerified: false };
    const { status, body } = await accept(token, other);
    assert.equal(status, 201, JSON.stringify(body));
    const user = await byEmail(email);
    assert.deepEqual([user.organizationId, user.role, user.emailVerified, user.name], [org.a, "MEMBER", true, "New Person"]);
    assert.equal(await byEmail(other.email), null);
    assert.equal(await stillThere(id), 0);
    const log = await db.auditLog.findFirst({ where: { entityId: id, action: "TEAM_INVITATION_ACCEPTED" } });
    assert.deepEqual([log.organizationId, log.actorId, log.metadata], [org.a, user.id, { role: "MEMBER" }]);
    const session = await send(null, "POST /api/auth/login", { body: { email, password: PASSWORD } });
    assert.equal(session.status, 200, session.text);
    await assertUntouched(JSON.stringify(body), "accept");
    await tidy();
  });

  await check("one link used ten times at once: one user", async () => {
    const { token, email } = await invited();
    const statuses = (await Promise.all(Array.from({ length: 10 }, () => accept(token)))).map((r) => r.status);
    assert.equal(statuses.filter((n) => n === 201).length, 1, String(statuses));
    assert.equal(await db.user.count({ where: { email } }), 1);
    await tidy();
  });

  await check("three links and one place: one user, and the other links can be used later", async () => {
    const links = [await invited(), await invited(), await invited()];
    await seats(2);
    const answers = await Promise.all(links.map((l) => accept(l.token)));
    assert.deepEqual(answers.map((r) => r.status).sort(), [201, 409, 409]);
    assert.ok(answers.every((r) => r.status === 201 || r.body.error === "INVITATION_ON_HOLD"));
    assert.equal(await db.user.count({ where: { organizationId: org.a } }), 2);
    assert.equal(await db.teamInvitation.count({ where: { id: { in: links.map((l) => l.id) } } }), 2);
    await tidy();
  });

  await check("joining while it is withdrawn, or while someone takes the address: one of the two wins", async () => {
    for (let n = 0; n < 5; n++) {
      const { token, id, email } = await invited();
      const [joined, gone] = await Promise.all([accept(token), send(a.token, "DELETE /api/auth/invitations/:id", { params: { id } })]);
      assert.deepEqual([joined.status, gone.status].sort(), joined.status === 201 ? [201, 404] : [200, 400]);
      assert.equal(Boolean(await byEmail(email)), joined.status === 201);

      const other = await invited();
      const [first, taken] = await Promise.all([
        accept(other.token),
        db.user.create({ data: { email: other.email, password: "x", organizationId: org.b } }).then(() => true, () => false),
      ]);
      assert.deepEqual([first.status, first.body.error], taken ? [409, "EMAIL_HAS_ACCOUNT"] : [201, undefined]);
      assert.equal((await byEmail(other.email)).organizationId, taken ? org.b : org.a);
      assert.equal(await stillThere(other.id), taken ? 1 : 0);
      if (taken) await db.user.delete({ where: { email: other.email } });
    }
    await tidy();
  });

  await check("ten invitations at once for two places: two are sent", async () => {
    await seats(4); // One member and one open invitation are there already.
    const asked = Array.from({ length: 10 }, (_, n) => send(a.token, INVITE, { body: { email: `${a.mark}-n${n}@example.test`, role: "MEMBER" } }));
    const statuses = (await Promise.all(asked)).map((r) => r.status);
    assert.deepEqual(statuses.sort(), [201, 201, ...Array(8).fill(402)]);
    assert.equal(await db.teamInvitation.count({ where: { organizationId: org.a } }), 3);
    assert.equal(vendor.filter((v) => v.includes('"teamInvitation"')).length, 2, "emails");
    vendor.length = 0;
    await tidy();
  });

  await check("the email holds the link; the answer, the row and the log don't", async () => {
    const email = `${a.mark}-Mixed@Example.test`;
    const { status, text } = await send(a.token, INVITE, { body: { email, role: "ADMIN" } });
    assert.equal(status, 201, text);
    const answer = JSON.parse(text);
    assert.deepEqual([answer.email, answer.invitation.email, answer.invitation.role], ["sent", email.toLowerCase(), "ADMIN"]);
    const mail = vendor.find((v) => v.includes('"teamInvitation"'));
    const token = /#token=([0-9a-f]{64})/.exec(mail)[1];
    assert.ok(mail.includes(`"inviterEmail":"${a.mark}@example.test"`) && !mail.includes(`${a.mark} name`) && !mail.includes(`${a.mark} user`), "names in the email");
    const { id } = answer.invitation;
    const row = await db.teamInvitation.findUnique({ where: { id } });
    const log = await db.auditLog.findFirst({ where: { entityId: id } });
    for (const place of [text, JSON.stringify(row), JSON.stringify(log)]) assert.ok(!place.includes(token), "the link's secret");
    assert.ok(!JSON.stringify(log).toLowerCase().includes("mixed"), "the address in the log");
    assert.equal(row.tokenHash, sha256(token));
    assert.ok(Math.abs(row.expiresAt - Date.now() - 7 * DAY) < 60_000, "seven days");
    assert.equal((await send(a.token, INVITE, { body: { email, role: "MEMBER" } })).status, 409, "a second invitation");

    vendor.length = 0;
    const again = await send(a.token, `${INVITE}/:id/resend`, { params: { id } });
    assert.equal(again.status, 200, again.text);
    const next = /#token=([0-9a-f]{64})/.exec(vendor.find((v) => v.includes('"teamInvitation"')))[1];
    assert.deepEqual([(await post("preview", { token })).status, (await post("preview", { token: next })).status], [400, 200], "old and new link");
    assert.equal((await accept(next)).status, 201);
    assert.equal((await byEmail(email.toLowerCase())).role, "ADMIN");
    vendor.length = 0;
    await tidy();
  });

  await check("an address with an account at B: the admin can't tell, and B's user stays as it is", async () => {
    const theirs = `${b.mark}@example.test`;
    const ask = async (email) => {
      const { status, text } = await send(a.token, INVITE, { body: { email, role: "MEMBER" } });
      const { invitation, ...rest } = JSON.parse(text);
      return { status, rest, role: invitation.role, id: invitation.id };
    };
    const [known, unknown] = [await ask(theirs), await ask(`${a.mark}-nobody@example.test`)];
    assert.deepEqual({ ...known, id: 0 }, { ...unknown, id: 0 });
    await db.teamInvitation.delete({ where: { id: known.id } });
    const link = await invited({ email: theirs });
    // From before addresses were stored in lower case.
    await db.user.update({ where: { id: b.ids.user }, data: { email: theirs.replace("only", "Only") } });
    const before = await db.user.findUnique({ where: { id: b.ids.user } });
    for (const answer of [await post("preview", { token: link.token }), await accept(link.token)]) {
      assert.deepEqual([answer.status, answer.body.error], [409, "EMAIL_HAS_ACCOUNT"]);
    }
    assert.deepEqual(await db.user.findUnique({ where: { id: b.ids.user } }), before);
    assert.equal(await stillThere(link.id), 1);
    await db.user.update({ where: { id: b.ids.user }, data: { email: theirs } });
    vendor.length = 0;
    await tidy();
  });

  await check("expired, withdrawn, unknown and malformed links get the same answer", async () => {
    const expired = await invited({ expiresAt: new Date(Date.now() - 1000) });
    const withdrawn = await invited();
    assert.equal((await send(a.token, "DELETE /api/auth/invitations/:id", { params: { id: withdrawn.id } })).status, 200);
    const tokens = [expired.token, withdrawn.token, randomBytes(32).toString("hex"), "x", { not: "" }, undefined];
    const answers = [];
    for (const token of tokens) answers.push(await post("preview", { token }), await accept(token));
    for (const answer of answers) assert.deepEqual(answer, answers[0]);
    assert.equal(answers[0].status, 400);
    await tidy();
  });

  await check("a customer on hold: nobody joins or is invited; the link works again afterwards", async () => {
    const { token, id } = await invited();
    const holds = [{ status: "PAST_DUE" }, { status: "SUSPENDED" }, { status: "CANCELED" }, { gdprDeletedAt: new Date() }];
    for (const data of holds) {
      await db.organization.update({ where: { id: org.a }, data });
      assert.deepEqual([(await accept(token)).body.error, (await send(a.token, INVITE, { body: { email: "x@example.test", role: "MEMBER" } })).status], ["INVITATION_ON_HOLD", 402], JSON.stringify(data));
      await db.organization.update({ where: { id: org.a }, data: { status: "ACTIVE", gdprDeletedAt: null } });
    }
    assert.equal(await stillThere(id), 1);
    assert.equal((await accept(token)).status, 201);
    await tidy();
  });

  await check("without a subscription nobody is invited or joins", async () => {
    const { token } = await invited();
    const { id, ...sub } = await db.subscription.delete({ where: { organizationId: org.a } });
    assert.equal((await send(a.token, INVITE, { body: { email: `${a.mark}-s@example.test`, role: "MEMBER" } })).status, 402);
    assert.equal((await accept(token)).status, 409);
    await db.subscription.create({ data: { id, ...sub } });
    await tidy();
  });

  await check("only an admin of the customer invites, and only as Admin or Member", async () => {
    const member = `${a.mark}-member`;
    await db.user.create({ data: { id: member, email: `${member}@example.test`, password: "x", role: "MEMBER", organizationId: org.a, emailVerified: true } });
    const body = { email: `${a.mark}-r@example.test`, role: "MEMBER" };
    assert.equal((await send(tokenOf(a, member, "MEMBER"), INVITE, { body })).status, 403);
    assert.equal((await send(a.token, INVITE, { body: { ...body, role: "VIEWER" } })).status, 400);
    assert.equal(await db.teamInvitation.count({ where: { organizationId: org.a } }), 1);
    await tidy();
  });

  await check("at most 20 invitation emails a day", async () => {
    const sent = (createdAt) => ({ actorType: "TENANT_USER", actorId: a.ids.user, organizationId: org.a, action: "TEAM_INVITATION_SENT", createdAt });
    await db.auditLog.createMany({ data: Array.from({ length: 20 }, (_, n) => sent(new Date(Date.now() - (n ? 1 : 25) * 36e5))) });
    const ask = (n) => send(a.token, INVITE, { body: { email: `${a.mark}-l${n}@example.test`, role: "MEMBER" } });
    assert.equal((await ask(1)).status, 201, "the 20th, as one is older than a day");
    assert.equal((await ask(2)).status, 429, "the 21st");
    vendor.length = 0;
    await tidy();
  });
}

await runIsolationCheck({
  prefix: "auth-isolation check",
  self: fileURLToPath(import.meta.url),
  service: "auth-service",
  env: { DNC_HASH_PEPPER: "isolation-check-pepper", NOTIFICATION_SERVICE_URL: "http://notification.test" },
  routes: ROUTES,
  elsewhere: ELSEWHERE,
  unmarked: /billing-mode/,
  vendorAnswer: (url) =>
    (url.href === "http://calling.test/internal/numbers/provision" && { jobId: "job" }) ||
    (url.href === "http://notification.test/internal/send-email" && { ok: true }),
  cleanUpFirst: async ({ db, where }) => {
    await db.subscription.deleteMany({ where });
    if (plan) await db.plan.delete({ where: { id: plan.id } });
  },
  seed,
  cases,
});

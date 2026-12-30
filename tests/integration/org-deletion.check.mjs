// CAL-070 real-database check: deleting an organisation, through the real built
// crm-service and billing-service apps and the real Prisma client, against a
// migrated Postgres. Stripe is faked where the SDK makes its HTTPS request; any
// other connection that would leave this machine is refused and fails the run.
//
// Run by the `migrations` job in .github/workflows/ci.yml, after
// `prisma migrate deploy` and these builds (and the generated client copied to
// shared/dist/prisma/generated, as for key-access-log.check.mjs):
//   shared, then crm-service, billing-service, auth-service, lead-service,
//   platform-service
//
//   DATABASE_URL=postgresql://...@localhost:5432/... \
//     node tests/integration/org-deletion.check.mjs
//
// The name does not match tests/**/*.test.ts, so `npm run test:all` skips it.
// It never skips: without a local DATABASE_URL it exits 1. It empties every
// table, so it refuses a database that already holds an organisation.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { inspect, isDeepStrictEqual } from "node:util";

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);
const CHILD_TIMEOUT_MS = 150_000;
const PREFIX = "org-deletion check";

function refuse(reason) {
  console.error(`${PREFIX}: FAILED: ${reason}`);
  process.exit(1);
}

// Checked before anything is loaded: the Prisma client reads env files on load.
function assertLocalDatabase() {
  const raw = process.env.DATABASE_URL;
  if (!raw) refuse("DATABASE_URL is not set");
  let url;
  try {
    url = new URL(raw);
  } catch {
    refuse("DATABASE_URL is not a URL");
  }
  // A `host` query parameter overrides the host in the authority part.
  if (!LOCAL_HOSTS.has(url.hostname) || url.searchParams.has("host")) {
    refuse("DATABASE_URL must point at localhost; this check writes and deletes rows");
  }
}

function parent() {
  assertLocalDatabase();
  const hex = () => randomBytes(24).toString("hex");
  const env = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    DATABASE_URL: process.env.DATABASE_URL,
    CAL070_CHECK_CHILD: "1",
    NODE_ENV: "production",
    LOG_LEVEL: "error",
    NEXTAUTH_SECRET: hex(),
    PLATFORM_JWT_SECRET: hex(),
    SECRETS_BACKEND: "env",
    DNC_HASH_PEPPER: hex(),
    STRIPE_SECRET_KEY: `sk_test_cal070${hex()}`,
    STRIPE_WEBHOOK_SECRET: `whsec_cal070${hex()}`,
    // Nothing listens there: no Redis is used, and none that happens to run is touched.
    REDIS_URL: "redis://127.0.0.1:1",
  };
  const child = spawnSync(process.execPath, [fileURLToPath(import.meta.url)], {
    env,
    stdio: ["ignore", "inherit", "inherit"],
    timeout: CHILD_TIMEOUT_MS,
    killSignal: "SIGKILL",
  });
  if (child.error?.code === "ETIMEDOUT") {
    refuse(`the process did not finish within ${CHILD_TIMEOUT_MS / 1000}s`);
  }
  if (child.status !== 0) refuse(`exit status ${child.status ?? child.signal}`);
  console.log(`${PREFIX}: PASSED`);
}

/** The services log every failed Redis connection; that noise would bury a failure. */
function muteRedisNoise() {
  for (const method of ["error", "warn", "log"]) {
    const print = console[method].bind(console);
    console[method] = (...args) => {
      if (!/ECONNREFUSED[^\n]*127\.0\.0\.1:1\b|port: 1\b/.test(inspect(args))) print(...args);
    };
  }
}

// =====================================================================
// Network: Stripe is answered locally, everything else non-local is refused.
// =====================================================================

const refusedConnections = [];
/** `open`: what Stripe lists for a customer. Listings are not recorded in `calls`. */
const stripe = { mode: "ok", calls: [], held: [], open: [], cards: [], port: 0 };

function guardNetwork() {
  const connect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function (...args) {
    let first = args[0];
    if (Array.isArray(first)) first = first[0];
    const isObject = typeof first === "object" && first !== null;
    const path = isObject ? first.path : typeof first === "string" ? first : undefined;
    const host = isObject ? first.host : typeof args[1] === "string" ? args[1] : undefined;
    if (!path && host && !LOCAL_HOSTS.has(host)) {
      refusedConnections.push(host);
      process.nextTick(() => this.destroy(new Error(`refused connection to ${host}`)));
      return this;
    }
    return connect.apply(this, args);
  };

  const httpsRequest = https.request;
  https.request = function (options, ...rest) {
    if (typeof options !== "object" || (options.host ?? options.hostname) !== "api.stripe.com") {
      return httpsRequest.call(this, options, ...rest);
    }
    const { ciphers, ...plain } = options;
    const request = http.request(
      { ...plain, protocol: "http:", host: "127.0.0.1", port: stripe.port, agent: false },
      ...rest,
    );
    // The SDK sends the body once the socket reports a finished TLS handshake.
    request.prependListener("socket", (socket) =>
      socket.once("connect", () => socket.emit("secureConnect")),
    );
    return request;
  };
}

function stripeAnswer(res, status, body) {
  res.writeHead(status, { "content-type": "application/json", "request-id": "req_cal070" });
  res.end(JSON.stringify(body));
}

function fakeStripe(req, res) {
  req.resume();
  req.on("end", () => {
    if (req.method === "GET" && req.url.startsWith("/v1/subscriptions?")) {
      const data = stripe.open.map((id) => ({ id, object: "subscription", status: "active" }));
      return stripeAnswer(res, 200, { object: "list", data, has_more: false });
    }
    if (req.method === "GET" && req.url.startsWith("/v1/payment_methods?")) {
      const mine = new URL(req.url, "http://stripe").searchParams.get("customer") === "cus_a";
      const data = (mine ? stripe.cards : []).map((id) => ({ id, object: "payment_method" }));
      return stripeAnswer(res, 200, { object: "list", data, has_more: false });
    }
    stripe.calls.push(`${req.method} ${req.url.split("?")[0]}`);
    const id = req.url.split("?")[0].split("/")[3];
    const subscription = (status) => ({ id, object: "subscription", status });
    const error = (type, code) => ({ error: { type, code, message: "cal070 fake" } });
    if (req.url.startsWith("/v1/invoices")) {
      return stripeAnswer(res, 200, { object: "list", data: [], has_more: false });
    }
    switch (stripe.mode) {
      case "ok":
        return stripeAnswer(res, 200, subscription("canceled"));
      case "error500":
        return stripeAnswer(res, 500, error("api_error"));
      case "hang":
        stripe.held.push(res);
        return;
      // Cancelling twice: Stripe rejects it, and the lookup shows it is over.
      case "alreadyCanceled":
        return req.method === "DELETE"
          ? stripeAnswer(res, 400, error("invalid_request_error"))
          : stripeAnswer(res, 200, subscription("canceled"));
      case "missing":
        return stripeAnswer(res, 404, error("invalid_request_error", "resource_missing"));
      default:
        return stripeAnswer(res, 500, error("api_error"));
    }
  });
}

// =====================================================================
// The schema, and what deletion does with each model
// =====================================================================

/** Every model of the schema is in exactly one list. See the plan's data map. */
const CLASSIFIED = {
  erased: [
    "Organization", "User", "PasswordResetToken", "Contact", "Lead", "CallLog", "Campaign",
    "Deal", "Task", "Note", "PublicApiKey", "GhlConnection", "GhlSyncEvent",
    "CalendarConnection", "Subscription", "ContactAttempt", "TeamInvitation",
    "TenantProvisioning",
    "DealHistory", "LocalPresenceNumber", "NumberReputationCheck", "CalendarBooking", "AvailabilityRule", "EscalationRoute", "PricingItem",
    "TenantWebhook", "WebhookDelivery", "EmailCampaign", "EmailRecipientList", "EmailCampaignList",
    "EmailRecipientListMember", "EmailSend", "EmailTemplate", "EmailAutomation", "EmailAutomationRun",
    "ColdSequence", "ColdSequenceStep", "ColdRecipient", "ColdSend", "ColdReply",
    "OutreachSequence", "OutreachStep", "OutreachRecipient", "CallEmbedding", "CallToolEvent",
    "CallSignal", "CallScorecard", "CoachingDigest", "CoachingInsight", "LeadIntentEvent",
    "PromptTrial", "PromptVariant", "PromptShadowRun", "PromptShadowResult",
  ],
  stopped: ["DunningState"],
  // Opt-outs, logs and money (D-033), and figures without a person in them.
  kept: [
    "Blacklist", "DNCEntry", "EmailSuppression", "AuditLog", "EmailLog", "UsageRecord",
    "CreditLedger", "CreditTransaction", "SpendCap", "TenantConcurrency", "TenantMarginSnapshot",
    "CampaignCostRollup", "CohortFunnelSnapshot",
  ],
  // Erased once the vendor confirms: the rest of CAL-121. Domains: domainRelease.ts.
  later: [
    "OrgVapiNumber", "ColdEmailDomain", "ColdEmailSender", "ColdEmailDomainReputation",
  ],
  // No organizationId, directly or through a relation.
  notTenant: [
    "PlatformUser", "Plan", "PlatformSecret", "KeyAccessLog", "CallWindowConfig",
    "StripeWebhookEvent", "ResendWebhookEvent", "ColdEmailVerification", "CampaignTemplate",
    "DncEntry",
    // Callora's own numbers (CAL-246). `name` holds the customer's id, which stays until
    // the number is given back, and after that as a record of what was paid for.
    "NumberPurchase",
  ],
};

const relationsOf = (model) =>
  model.fields.filter((f) => f.kind === "object" && f.relationFromFields?.length);

/** Models with an organizationId, directly or through a relation. */
function tenantModels(models) {
  const tenant = new Set(["Organization"]);
  let size = 0;
  while (size !== tenant.size) {
    size = tenant.size;
    for (const model of models) {
      if (
        model.fields.some((f) => f.name === "organizationId") ||
        relationsOf(model).some((f) => tenant.has(f.type))
      ) {
        tenant.add(model.name);
      }
    }
  }
  return tenant;
}

function assertEveryModelClassified(models) {
  const listed = Object.values(CLASSIFIED).flat();
  const names = models.map((m) => m.name);
  const twice = listed.filter((n, i) => listed.indexOf(n) !== i);
  assert.deepEqual(twice, [], "models listed twice in CLASSIFIED");
  assert.deepEqual(
    names.filter((n) => !listed.includes(n)),
    [],
    "models the deletion does not account for: add each to CLASSIFIED in this file " +
      "(erased, stopped, kept, later or notTenant) after deciding what deletion does with it",
  );
  assert.deepEqual(listed.filter((n) => !names.includes(n)), [], "listed models that don't exist");
  const tenant = tenantModels(models);
  assert.deepEqual(
    CLASSIFIED.notTenant.filter((n) => tenant.has(n)),
    [],
    "models listed as notTenant that hold an organisation's data",
  );
}

// =====================================================================
// Seeding, generated from the schema so that a new column is filled too
// =====================================================================

const PAST = (n) => new Date(Date.UTC(2026, 0, 2 + n, 12));
const ORGS = { a: "cal070-org-a", b: "cal070-org-b" };
const PASSWORD = "Cal070-check-password!";
const delegate = (db, model) => db[model[0].toLowerCase() + model.slice(1)];
const apiKey = (org) => `cal_${org}_${"k".repeat(32)}`;
/** lead-service's own hash, loaded in the child. */
let hashApiKey;

function parentsFirst(models) {
  const byName = new Map(models.map((m) => [m.name, m]));
  const done = [];
  const visit = (model, seen) => {
    if (done.includes(model.name) || seen.has(model.name)) return;
    seen.add(model.name);
    for (const f of relationsOf(model)) visit(byName.get(f.type), seen);
    done.push(model.name);
  };
  for (const model of models) visit(model, new Set());
  return done.map((n) => byName.get(n));
}

function makeSeeder(db, dmmf, planId, passwordHash) {
  const byName = new Map(dmmf.datamodel.models.map((m) => [m.name, m]));
  const enums = new Map(dmmf.datamodel.enums.map((e) => [e.name, e.values.map((v) => v.name)]));
  const made = {};

  const overrides = (model, org, n) => {
    switch (model) {
      case "Organization":
        return {
          status: "ACTIVE",
          aiCallerName: `${org}~caller`,
          sandboxMode: false,
          gdprDeletedAt: null,
          zapierTriggerToken: `zap-${org}`,
        };
      case "User":
        return {
          role: ["ADMIN", "MEMBER", "VIEWER"][n],
          email: `${org}.user${n}@example.test`,
          password: passwordHash,
          deletedAt: null,
          emailVerified: true,
          tokenVersion: 1,
          twoFAEnabled: true,
          twoFARecoveryCodes: [`${org}~recovery`],
        };
      case "Subscription":
        return { status: "ACTIVE", stripeSubscriptionId: `sub_${org}`, stripeCustomerId: `cus_${org}` };
      case "PublicApiKey":
        return {
          keyHash: hashApiKey(n ? `${apiKey(org)}${n}` : apiKey(org)),
          revokedAt: null,
          scopes: ["read"],
        };
      case "TenantWebhook":
      case "EmailAutomation":
        return { active: true };
      case "Lead":
        return { doNotCall: false, consentGiven: false };
      case "Campaign":
        return { status: n ? "PAUSED" : "RUNNING" };
      case "EmailCampaign":
        return { status: ["SCHEDULED", "SENDING", "DRAFT"][n] };
      case "ColdSequence":
      case "OutreachSequence":
        return { status: n ? "DRAFT" : "RUNNING" };
      case "EmailAutomationRun":
        return { status: n ? "COMPLETED" : "RUNNING" };
      case "DunningState":
        return { status: n ? "RESOLVED" : "ACTIVE" };
      case "GhlConnection":
        return { status: "ACTIVE" };
      case "ColdRecipient":
        return { status: ["ACTIVE", "UNSUBSCRIBED", "REPLIED"][n] };
      case "ColdReply":
        // Not a relation in the schema, so named here.
        return { recipientId: `${org}~ColdRecipient~id~${n}`, ...(n ? {} : { classifiedAt: null }) };
      case "EmailSend":
      case "EmailRecipientListMember":
        return n ? {} : { unsubscribedAt: null };
      default:
        return {};
    }
  };

  /** One row of `model` for `org`; `n` keeps its values and parents distinct. */
  async function row(modelName, org, n, extra = {}) {
    const model = byName.get(modelName);
    const data = {};
    const relationFields = new Map();
    for (const f of relationsOf(model)) {
      f.relationFromFields.forEach((from) => relationFields.set(from, f.type));
    }
    for (const f of model.fields) {
      if (f.kind === "object") continue;
      const orgId = ORGS[org];
      if (modelName === "Organization" && f.name === "id") data.id = orgId;
      else if (f.name === "organizationId") data[f.name] = orgId;
      else if (relationFields.has(f.name)) {
        const type = relationFields.get(f.name);
        if (type === "Organization") data[f.name] = orgId;
        else if (type === "Plan") data[f.name] = planId;
        else {
          const parents = made[org]?.[type] ?? [];
          if (parents.length) data[f.name] = parents[n % parents.length].id;
          else if (f.isRequired) throw new Error(`seed: no ${type} for ${modelName}`);
        }
      } else if (f.name === "deletedAt") data[f.name] = n === 1 ? PAST(9) : null;
      else if (f.kind === "enum") {
        const value = enums.get(f.type)[0];
        data[f.name] = f.isList ? [value] : value;
      } else if (f.type === "String") {
        const value = `${org}~${modelName}~${f.name}~${n}`;
        data[f.name] = f.isList ? [value] : value;
      } else if (f.type === "Int") data[f.name] = f.isList ? [n + 1] : n + 1;
      else if (f.type === "Float") data[f.name] = 1.5;
      else if (f.type === "Boolean") {
        if (!f.hasDefaultValue) data[f.name] = false;
      } else if (f.type === "DateTime") data[f.name] = PAST(n);
      else if (f.type === "Json") data[f.name] = { note: `${org}~${modelName}~${f.name}` };
      else throw new Error(`seed: no value for ${modelName}.${f.name} (${f.type})`);
    }
    Object.assign(data, overrides(modelName, org, n), extra);
    const created = await delegate(db, modelName).create({ data });
    ((made[org] ??= {})[modelName] ??= []).push(created);
    return created;
  }

  /** How many rows of a model one organisation gets. */
  const rowsFor = (model) => {
    if (model.name === "Organization") return 1;
    if (model.fields.some((f) => f.name === "organizationId" && f.isUnique)) return 1;
    return ["User", "EmailCampaign"].includes(model.name) ? 3 : 2;
  };

  return { row, rowsFor, made };
}

async function seed(db, dmmf, passwordHash) {
  const plan = await db.plan.create({
    data: {
      tier: "PRO", name: "cal070", stripePriceId: "price_cal070", monthlyCallQuota: 1000,
      monthlyLeadQuota: 1000, seatLimit: 10, priceCents: 100,
    },
  });
  const { row, rowsFor, made } = makeSeeder(db, dmmf, plan.id, passwordHash);
  const tenant = tenantModels(dmmf.datamodel.models);
  for (const model of parentsFirst(dmmf.datamodel.models)) {
    if (!tenant.has(model.name)) continue;
    for (const org of Object.keys(ORGS)) {
      for (let n = 0; n < rowsFor(model); n++) await row(model.name, org, n);
    }
  }

  // The rows that tell the "where" clauses apart.
  for (const org of Object.keys(ORGS)) {
    await row("Lead", org, 2, { doNotCall: true });
    await row("Lead", org, 3, { consentGiven: true });
    await row("Lead", org, 4, { doNotCall: true, deletedAt: PAST(9) });
    await row("Lead", org, 5, { phone: null, notes: null, address: null });
    await row("CallLog", org, 2, { transcript: null, summary: null });
    for (const [i, status] of ["DRAFT", "COMPLETED", "CANCELLED", "FAILED"].entries()) {
      await row("Campaign", org, 2 + i, { status });
    }
    await row("DunningState", org, 2, { status: "SUSPENDED" });
    await row("Contact", org, 2, { email: null, address: null });
    // Removed from the team earlier; their note keeps its author (CAL-259).
    const removed = await row("User", org, 3, {
      role: "VIEWER",
      email: `removed+${randomUUID()}@callora.local`,
      password: randomBytes(32).toString("hex"),
      emailVerified: false,
      deletedAt: PAST(9),
    });
    await row("Note", org, 2, { authorId: removed.id });
    // Someone whose reply couldn't be fetched: only the marker of lib/unreadReply.ts is left.
    const { email } = await row("ColdRecipient", org, 2);
    const person = createHash("sha256").update(JSON.stringify([ORGS[org], email.toLowerCase()])).digest("hex");
    await db.resendWebhookEvent.create({
      data: { id: `unread:${org}`, type: `inbound.unread:${ORGS[org]}:${person}`, processedAt: null },
    });
  }
  // Records that belong to everyone.
  await db.dncEntry.create({ data: { phoneE164: "+15550000001", source: "cal070" } });
  await db.dNCEntry.create({ data: { phoneHash: "global-hash", organizationId: null, source: "cal070" } });
  await db.emailSuppression.create({
    data: { email: "global@example.test", organizationId: null, reason: "cal070" },
  });

  for (const name of tenant) {
    for (const org of Object.keys(ORGS)) {
      assert.ok(made[org][name]?.length, `seed: ${name} has no row for organisation ${org}`);
    }
  }
}

// =====================================================================
// Whole-database snapshots, and what deletion must turn them into
// =====================================================================

const rowKey = (r) => r.id ?? r.key ?? `${r.campaignId}:${r.listId}`;

async function snapshot(db) {
  const tables = await db.$queryRaw`
    SELECT table_name::text AS name FROM information_schema.tables
    WHERE table_schema = current_schema() AND table_type = 'BASE TABLE'
      AND table_name <> '_prisma_migrations'
    ORDER BY 1`;
  const out = {};
  for (const { name } of tables) {
    // An identifier can't be a parameter; the names come from the catalogue.
    const rows = await db.$queryRawUnsafe(
      `SELECT row_to_json(t)::text AS line FROM "${name.replaceAll('"', '""')}" t`,
    );
    out[name] = new Map(rows.map((r) => JSON.parse(r.line)).map((r) => [rowKey(r), r]));
  }
  return out;
}

// A matcher is a function (actual) => boolean in an expected row.
const ANY = () => true;
/** A UTC timestamp (as stored) written within the last few minutes. */
const NOW = (value) =>
  typeof value === "string" && Math.abs(Date.parse(`${value}Z`) - Date.now()) < 5 * 60_000;
const matching = (regex) => (value) => typeof value === "string" && regex.test(value);

const isErasedUser = (u) =>
  /^deleted\+[0-9a-f-]{36}@callora\.local$/.test(u.email) && /^[0-9a-f]{64}$/.test(u.password);

/** What step 1 changes. Returns the new columns, or null to leave the row. */
function stopRule(table, row) {
  switch (table) {
    case "Campaign":
      return ["DRAFT", "COMPLETED", "CANCELLED", "FAILED"].includes(row.status)
        ? null
        : { status: "CANCELLED", updatedAt: NOW };
    case "EmailCampaign":
      return ["SCHEDULED", "SENDING"].includes(row.status) ? { status: "PAUSED", updatedAt: NOW } : null;
    case "ColdSequence":
    case "OutreachSequence":
      return row.status === "RUNNING" ? { status: "PAUSED", updatedAt: NOW } : null;
    case "EmailAutomation":
    case "TenantWebhook":
      return { active: false, updatedAt: ANY };
    case "EmailAutomationRun":
      return row.status === "RUNNING" ? { status: "CANCELED" } : null;
    case "DunningState":
      return row.status === "RESOLVED" ? null : { status: "CANCELED", updatedAt: ANY };
    case "GhlConnection":
      return { status: "REVOKED", updatedAt: ANY };
    default:
      return null;
  }
}

const DELETED_TABLES = new Set([
  "PasswordResetToken", "PublicApiKey", "GhlSyncEvent", "GhlConnection", "CalendarConnection", "ContactAttempt",
  "TeamInvitation",
  ...CLASSIFIED.erased.slice(CLASSIFIED.erased.indexOf("DealHistory")),
  "Deal", "Task", "Note",
]);

/** What the plans of CAL-070 and CAL-121 say. Returns "delete", the new columns, or null. */
function eraseRule(table, row) {
  // A call that may still be reported keeps its claim for a day, without the number (CAL-291).
  if (table === "ContactAttempt" && row.channel === "CALL" && ["CLAIMED", "UNKNOWN"].includes(row.state) && Date.now() - Date.parse(`${row.claimedAt}Z`) < 86_400_000) {
    return row.destination === "" ? null : { destination: "", stepKey: row.campaignId ? row.stepKey : row.id };
  }
  if (DELETED_TABLES.has(table) || table === "ResendWebhookEvent") return "delete";
  const stopped = stopRule(table, row);
  switch (table) {
    case "Organization":
      return {
        status: "CANCELED",
        name: row.name.startsWith("Deleted Organization ")
          ? row.name
          : matching(/^Deleted Organization [0-9a-f]{8}$/),
        aiCallerName: "Alex",
        aiCallerCompany: "",
        aiCallerPhone: "",
        aiSystemPrompt: null,
        vapiPhoneNumberId: null,
        vapiPhoneNumber: null,
        zapierTriggerToken: null,
        gdprDeletedAt: row.gdprDeletedAt ?? NOW,
        updatedAt: ANY,
      };
    case "User":
      return isErasedUser(row)
        ? null
        : {
            name: matching(/^DELETED_USER_[0-9a-f]{8}$/),
            email: matching(/^deleted\+[0-9a-f-]{36}@callora\.local$/),
            password: matching(/^[0-9a-f]{64}$/),
            emailVerified: false,
            verifyToken: null,
            verifyTokenExp: null,
            twoFASecret: null,
            twoFAEnabled: false,
            twoFARecoveryCodes: (v) => Array.isArray(v) && v.length === 0,
            ssoProvider: null,
            ssoSubject: null,
            tokenVersion: row.tokenVersion + 1,
            updatedAt: NOW,
          };
    case "Contact":
      return /^deleted:[0-9a-f-]{36}$/.test(row.phone) && row.businessName === "[DELETED]" && !row.email &&
        !row.address && !row.tags.length && !row.ghlContactId
        ? null
        : {
            businessName: "[DELETED]", phone: matching(/^deleted:[0-9a-f-]{36}$/), email: null, address: null,
            tags: (v) => Array.isArray(v) && v.length === 0, ghlContactId: null, updatedAt: NOW,
          };
    case "Lead": {
      const patch = {};
      if (row.businessName !== "[DELETED]" || row.address !== null || row.notes !== null) {
        Object.assign(patch, { businessName: "[DELETED]", address: null, notes: null, updatedAt: NOW });
      }
      const scores = {
        enrichmentJson: null, enrichedAt: null, interestScore: 0, score: null, scoreReason: null,
        scoredAt: null, bestCallHourLocal: null, bestCallDow: null, industry: null,
      };
      if (Object.entries(scores).some(([k, v]) => row[k] !== v)) Object.assign(patch, scores, { updatedAt: NOW });
      if (!row.doNotCall && !row.consentGiven && row.phone !== null) {
        Object.assign(patch, { phone: null, updatedAt: NOW });
      }
      return Object.keys(patch).length ? patch : null;
    }
    case "CallLog":
      return row.transcript === "[REDACTED]" && row.summary === "[REDACTED]"
        ? null
        : { transcript: "[REDACTED]", summary: "[REDACTED]" };
    case "Campaign": {
      const patch = { ...stopped };
      if (row.name !== "[DELETED]" || row.type !== "[DELETED]" || row.prompt !== null) {
        Object.assign(patch, { name: "[DELETED]", type: "[DELETED]", prompt: null, updatedAt: NOW });
      }
      if (row.deletedAt === null) Object.assign(patch, { deletedAt: NOW, updatedAt: NOW });
      return Object.keys(patch).length ? patch : null;
    }
    case "TenantProvisioning":
      return row.defaultPaymentMethodId === null && row.failureReason === null
        ? null
        : { defaultPaymentMethodId: null, failureReason: null, updatedAt: NOW };
    case "Subscription":
      return row.status === "CANCELED" ? null : { status: "CANCELED", updatedAt: NOW };
    default:
      return stopped;
  }
}

/** Tables without an `organizationId` of their own. */
const PARENTS = {
  EmailCampaignList: ["EmailCampaign", "campaignId"],
  EmailRecipientListMember: ["EmailRecipientList", "listId"],
  ColdSequenceStep: ["ColdSequence", "sequenceId"],
  OutreachStep: ["OutreachSequence", "sequenceId"],
  CoachingInsight: ["CoachingDigest", "digestId"],
  PromptShadowResult: ["PromptShadowRun", "shadowRunId"],
  NumberReputationCheck: ["LocalPresenceNumber", "numberId"],
};
/** Opted out: one of a list, one of a campaign, and three by a cold sequence's status, unread reply or marker. */
const ERASED_ROWS = { AuditLog: 2, EmailSuppression: 5 };

/** The step 1 state: marked, everything stopped, nothing erased. */
const markRule = (table, row) =>
  table === "Organization"
    ? { gdprDeletedAt: row.gdprDeletedAt ?? NOW, updatedAt: ANY }
    : stopRule(table, row);

/**
 * Asserts that `after` is `before` with `rule` applied to the rows of one
 * organisation and nothing else touched. `added` counts the new rows expected
 * per table; their content is checked by the caller.
 */
function assertDatabase(before, after, { orgId, rule = () => null, added = {} }, label) {
  const leads = before.Lead;
  const users = before.User;
  const ownerOf = (table, row) => {
    if (table === "Organization") return row.id;
    if (table === "CallLog") return leads.get(row.leadId)?.organizationId;
    if (table === "PasswordResetToken") return users.get(row.userId)?.organizationId;
    if (table === "ResendWebhookEvent") return row.type.split(":")[1];
    const via = PARENTS[table];
    if (via) return before[via[0]].get(row[via[1]])?.organizationId;
    return row.organizationId;
  };
  const problems = [];
  const show = (v) => (typeof v === "function" ? "<a new value>" : JSON.stringify(v));
  for (const [table, rows] of Object.entries(before)) {
    const now = after[table];
    const extra = [...now.keys()].filter((k) => !rows.has(k)).length;
    // Billing reading its Stripe key adds KeyAccessLog rows.
    if (table !== "KeyAccessLog" && extra !== (added[table] ?? 0)) {
      problems.push(`${table}: ${extra} rows added, expected ${added[table] ?? 0}`);
    }
    for (const [key, row] of rows) {
      const patch = orgId && ownerOf(table, row) === orgId ? rule(table, row) : null;
      const actual = now.get(key);
      const who = `${table} ${row.organizationId ?? ""} ${key}`;
      if (patch === "delete") {
        if (actual) problems.push(`${who}: not deleted`);
        continue;
      }
      if (!actual) {
        problems.push(`${who}: row is gone`);
        continue;
      }
      for (const column of new Set([...Object.keys(row), ...Object.keys(actual)])) {
        const want = patch && column in patch ? patch[column] : row[column];
        const ok = typeof want === "function" ? want(actual[column]) : isDeepStrictEqual(actual[column], want);
        if (!ok) problems.push(`${who}.${column}: ${show(actual[column])}, expected ${show(want)}`);
      }
    }
  }
  assert.ok(
    problems.length === 0,
    `${label}: ${problems.length} differences\n  ${problems.slice(0, 15).join("\n  ")}`,
  );
}

const newRows = (before, after, table) =>
  [...after[table].values()].filter((r) => !before[table].has(rowKey(r)));

function assertAudit(before, after, orgId, userId, actions, reason) {
  const rows = newRows(before, after, "AuditLog").filter((r) => r.action.startsWith("GDPR_DELETE"));
  assert.deepEqual(rows.map((r) => r.action).sort(), [...actions].sort(), "new deletion audit rows");
  for (const row of rows) {
    assert.equal(row.actorId, userId, `${row.action}: actorId`);
    assert.equal(row.actorType, "TENANT_USER", `${row.action}: actorType`);
    assert.equal(row.organizationId, orgId, `${row.action}: organizationId`);
    assert.equal(row.targetOrganizationId, orgId, `${row.action}: targetOrganizationId`);
    assert.equal(row.entityId, orgId, `${row.action}: entityId`);
    assert.equal(row.metadata.reason, reason, `${row.action}: reason`);
    // Ids hold "~User~id~" and the like; names, emails and phones must not appear.
    assert.doesNotMatch(
      JSON.stringify(row),
      /@example\.test|~(User|Contact|Lead)~(name|email|phone|businessName|address)~/,
      `${row.action}: holds personal data`,
    );
  }
  return rows;
}

// =====================================================================
// The check
// =====================================================================

async function child() {
  assertLocalDatabase();
  guardNetwork();
  muteRedisNoise();

  const require = createRequire(import.meta.url);
  const requireAuthService = createRequire(require.resolve("../../services/auth-service/package.json"));
  const bcrypt = requireAuthService("bcryptjs");
  const jwt = requireAuthService("jsonwebtoken");
  const { rawPrisma: db } = require("../../shared/dist/prisma/index.js");
  const { Prisma } = require("../../shared/dist/prisma/generated/index.js");
  const dmmf = Prisma.dmmf;

  // Capture the delayed second erase pass instead of waiting 15 minutes for it.
  const delayed = [];
  const realSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (fn, ms, ...args) => {
    if (ms === 15 * 60_000) {
      delayed.push(fn);
      return realSetTimeout(() => {}, 0);
    }
    return realSetTimeout(fn, ms, ...args);
  };
  const sleep = (ms) => new Promise((resolve) => realSetTimeout(resolve, ms));

  const listen = (handler) =>
    new Promise((resolve) => {
      const server = http.createServer(handler).listen(0, "127.0.0.1", () => resolve(server));
    });
  const urlOf = (server) => `http://127.0.0.1:${server.address().port}`;

  stripe.port = (await listen(fakeStripe)).address().port;
  const servers = {};
  for (const service of ["crm", "billing", "auth", "lead", "platform"]) {
    const { createApp } = require(`../../services/${service}-service/dist/app.js`);
    servers[service] = urlOf(await listen(createApp()));
  }
  ({ hashApiKey } = require("../../services/lead-service/dist/middleware/apiKeyAuth.js"));
  const { eraseExpired } = require("../../services/crm-service/dist/services/retention.js");
  const { eraseLateRows, eraseRecentlyDeleted } = require("../../services/crm-service/dist/services/orgDeletion.js");
  const closed = await listen(() => {});
  const unreachable = urlOf(closed);
  closed.close();
  process.env.BILLING_SERVICE_URL = servers.billing;

  async function call(service, method, path, { token, body, headers = {} } = {}) {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const res = await fetch(`${servers[service]}${path}`, {
      method,
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(payload ? { "content-type": "application/json" } : {}),
        ...headers,
      },
      body: payload,
    });
    const text = await res.text();
    let json;
    try {
      json = JSON.parse(text);
    } catch {
      json = undefined;
    }
    return { status: res.status, body: json, text };
  }

  const login = (org, n) =>
    call("auth", "POST", "/api/auth/login", {
      body: { email: `${org}.user${n}@example.test`, password: PASSWORD },
    });
  const tokens = async (org) => {
    const out = [];
    for (let n = 0; n < 3; n++) {
      const res = await login(org, n);
      assert.equal(res.status, 200, `login ${org}.user${n}: ${res.status} ${res.text}`);
      out.push(res.body.token);
    }
    return out;
  };
  const adminId = async (org) =>
    (await db.user.findFirst({ where: { organizationId: ORGS[org], role: "ADMIN" } })).id;
  const deleteOrg = (token, extra = {}, request = {}) =>
    call("crm", "DELETE", "/api/privacy/delete", {
      token,
      body: { confirmation: "DELETE_MY_ORG", ...extra },
      ...request,
    });

  const occupied = await db.organization.count();
  const inUse = (await db.plan.count()) + (await db.platformUser.count()) + (await db.platformSecret.count());
  if (inUse > 0) refuse("the database holds plans, operators or stored keys; this check empties every table");
  if (occupied > 0) refuse("the database holds organisations; this check needs an empty, migrated one");

  const passwordHash = bcrypt.hashSync(PASSWORD, 10);
  const truncate = async () => {
    const tables = await db.$queryRaw`
      SELECT table_name::text AS name FROM information_schema.tables
      WHERE table_schema = current_schema() AND table_type = 'BASE TABLE'
        AND table_name <> '_prisma_migrations'`;
    await db.$executeRawUnsafe(`TRUNCATE ${tables.map((t) => `"${t.name}"`).join(", ")} CASCADE`);
  };
  const reset = async () => {
    await truncate();
    await seed(db, dmmf, passwordHash);
    stripe.mode = "ok";
    stripe.open = [];
    stripe.cards = [];
    stripe.calls.length = 0;
    delayed.length = 0;
    process.env.BILLING_SERVICE_URL = servers.billing;
  };

  /** Runs `during` with a trigger that runs `body` (plpgsql) at the given event. */
  async function withTrigger(event, level, body, during) {
    const table = event.split(" ON ")[1];
    await db.$executeRawUnsafe(`
      CREATE OR REPLACE FUNCTION cal070_check_trigger() RETURNS trigger AS $$
      BEGIN ${body} RETURN NEW; END $$ LANGUAGE plpgsql`);
    await db.$executeRawUnsafe(
      `CREATE TRIGGER cal070_check ${event} FOR EACH ${level} EXECUTE FUNCTION cal070_check_trigger()`,
    );
    try {
      return await during();
    } finally {
      await db.$executeRawUnsafe(`DROP TRIGGER cal070_check ON ${table}`);
      await db.$executeRawUnsafe(`DROP FUNCTION cal070_check_trigger()`);
    }
  }
  /** At the GDPR_DELETE audit insert, the last statement of the erase. */
  const onFinalAudit = (body, during) =>
    withTrigger(
      'BEFORE INSERT ON "AuditLog"',
      "ROW",
      `IF NEW."action" = 'GDPR_DELETE' THEN ${body} END IF;`,
      during,
    );
  const erasePausedNow = async () => {
    for (let i = 0; i < 100; i++) {
      const rows = await db.$queryRaw`
        SELECT 1 AS one FROM pg_stat_activity
        WHERE wait_event = 'PgSleep' AND datname = current_database()`;
      if (rows.length) return;
      await sleep(50);
    }
    assert.fail("the erase never reached its audit row");
  };

  const failures = [];
  const scenario = async (name, fn) => {
    const started = Date.now();
    try {
      await reset();
      await fn();
      console.log(`${PREFIX}: ok    ${name} (${((Date.now() - started) / 1000).toFixed(1)}s)`);
    } catch (err) {
      failures.push(name);
      console.error(`${PREFIX}: FAIL  ${name}\n${err.stack ?? err}`);
    }
  };
  // Stored timestamps are UTC without a zone; a session in another zone must not change that.
  const [{ name: database }] = await db.$queryRaw`SELECT current_database()::text AS name`;
  await db.$executeRawUnsafe(`ALTER DATABASE "${database}" SET timezone TO 'America/Toronto'`);
  await db.$disconnect();

  try {
    assertEveryModelClassified(dmmf.datamodel.models);
    console.log(`${PREFIX}: ok    every one of the ${dmmf.datamodel.models.length} models is accounted for`);

    await scenario("a full deletion: A matches the Part 1 column, everything else is identical", async () => {
      const a = await tokens("a");
      const b = await tokens("b");
      const userId = await adminId("a");

      const exported = await call("crm", "GET", "/api/privacy/export", { token: a[0] });
      assert.equal(exported.status, 200, `export: ${exported.text.slice(0, 300)}`);
      assert.equal(exported.body.organization.id, ORGS.a);
      assert.ok(!exported.text.includes(ORGS.b) && !exported.text.includes("b.user"), "export holds B's data");
      assert.equal(exported.body.contacts._count, 3, "export includes soft-deleted contacts");

      // Someone removed from the team: hidden from lists, still the author, and in the export (CAL-259).
      const { default: shared } = require("../../shared/dist/prisma/index.js");
      const inA = { organizationId: ORGS.a };
      const removed = await shared.user.findFirst({ where: { ...inA, deletedAt: { not: null } } });
      assert.equal(removed.name, "a~User~name~3");
      assert.equal((await shared.user.findMany({ where: inA })).length, 3, "findMany shows a removed user");
      assert.equal(await shared.user.count({ where: inA }), 3, "count includes a removed user");
      assert.equal(await shared.user.findFirst({ where: { id: removed.id } }), null, "findFirst shows a removed user");
      const note = await shared.note.findFirst({ where: { authorId: removed.id }, include: { author: true } });
      assert.equal(note.author.name, removed.name, "a note lost its author");
      assert.equal(exported.body.users._count, 4, "export includes removed users");
      assert.ok(exported.text.includes(removed.email), "export lacks the removed user");
      assert.equal(exported.body.invitations._count, 2, "export includes open invitations");
      assert.ok(!/tokenHash/i.test(exported.text), "export holds the hash of an invitation link");
      // CAL-121: each kind has the customer's rows (every table is seeded), and no secret.
      for (const [name, part] of Object.entries(exported.body)) {
        if (part?._entity && name !== "billingHistory") assert.ok(part._count > 0, `export: nothing under ${name}`);
      }
      const others = /(^|[^a-z0-9])b~\w+~\w+/i;
      assert.ok(!others.test(exported.text), `export holds a row of B's: ${others.exec(exported.text)?.[0]}`);
      const secrets = /~(zapierTriggerToken|secret|keyHash|accessToken|refreshToken|unsubToken|errorMessage|password)~|zap-a/;
      assert.ok(!secrets.test(exported.text), `export holds a secret: ${secrets.exec(exported.text)?.[0]}`);
      stripe.calls.length = 0;

      // Before CAL-281 any text could be stored as a phone number; it must not block the deletion.
      const { id: other } = await db.contact.findFirst({ where: { organizationId: ORGS.a } });
      await db.contact.create({ data: { organizationId: ORGS.a, businessName: "blocker", phone: `deleted:${other}` } });
      // Paid for before the one we have stored.
      stripe.open = ["sub_a", "sub_a_first"];
      stripe.cards = ["pm_a", "pm_a_old"];

      const before = await snapshot(db);
      const res = await deleteOrg(a[0], { reason: "closing down" });
      assert.equal(res.status, 200, res.text);
      const after = await snapshot(db);

      assertDatabase(before, after, { orgId: ORGS.a, rule: eraseRule, added: ERASED_ROWS }, "after deletion");
      assert.deepEqual(
        newRows(before, after, "EmailSuppression").map((r) => [r.organizationId, r.email, r.reason]).sort(),
        ["ColdRecipient~email~0", "ColdRecipient~email~1", "ColdRecipient~email~2", "EmailRecipientListMember~email~1", "EmailSend~email~1"]
          .map((who) => [ORGS.a, `a~${who}`.toLowerCase(), "UNSUBSCRIBED"]),
        "who opted out of A's emails",
      );
      const audit = assertAudit(before, after, ORGS.a, userId, ["GDPR_DELETE_REQUESTED", "GDPR_DELETE"], "closing down");
      const done = audit.find((r) => r.action === "GDPR_DELETE");
      assert.equal(done.metadata.stripeCancelled, true);
      assert.equal(res.body.anonymisationHash, done.metadata.anonymisationHash);
      assert.equal(res.body.success, true);
      assert.ok(NOW(res.body.gdprDeletedAt.replace("Z", "")), "gdprDeletedAt in the response");
      assert.deepEqual(stripe.calls, ["DELETE /v1/subscriptions/sub_a", "DELETE /v1/subscriptions/sub_a_first",
        "POST /v1/payment_methods/pm_a/detach", "POST /v1/payment_methods/pm_a_old/detach"]);
      assert.equal(delayed.length, 1, "a later erase pass is scheduled");

      // The kept records, named: identical for both organisations.
      for (const table of ["Blacklist", "DNCEntry", "DncEntry", "EmailLog", "UsageRecord", "CreditTransaction", "CreditLedger"]) {
        assert.ok(before[table].size >= 2 || table === "DncEntry", `${table} is seeded`);
        assert.deepEqual(after[table], before[table], `${table} changed`);
      }
      for (const [id, lead] of before.Lead) {
        if (!lead.doNotCall && !lead.consentGiven) continue;
        for (const column of ["phone", "doNotCall", "doNotCallAt", "doNotCallReason", "consentGiven", "consentTimestamp", "consentSource", "consentIpAddress"]) {
          assert.deepEqual(after.Lead.get(id)[column], lead[column], `Lead.${column} is opt-out or consent evidence`);
        }
      }
      for (const [id, row] of before.AuditLog) assert.deepEqual(after.AuditLog.get(id), row, "an audit row changed");

      for (let n = 0; n < 3; n++) {
        const old = await call("crm", "GET", "/api/privacy/status", { token: a[n] });
        assert.equal(old.status, 401, `old token of A user ${n}`);
        assert.equal((await login("a", n)).status, 401, `old password of A user ${n}`);
        assert.equal((await login("b", n)).status, 200, `B user ${n} can still sign in`);
      }
      assert.equal((await call("crm", "GET", "/api/privacy/status", { token: b[0] })).status, 200);
      const oldKey = await call("lead", "GET", "/api/v1/leads", { token: apiKey("a") });
      assert.equal(oldKey.status, 401, `A's API key: ${oldKey.status} ${oldKey.text}`);
      const keptKey = await call("lead", "GET", "/api/v1/leads", { token: apiKey("b") });
      assert.equal(keptKey.status, 200, `B's API key: ${keptKey.status} ${keptKey.text}`);
      const zap = (org) =>
        call("crm", "POST", `/api/webhooks/zapier/subscribe?token=zap-${org}&url=https://hooks.zapier.com/x&event=CALL_COMPLETED`, { body: {} });
      assert.equal((await zap("a")).status, 401, "A's Zapier token");
      assert.ok((await zap("b")).status < 300, "B's Zapier token");

      const { assertWithinQuota, meterAndCharge } = require("../../shared/dist/quota/index.js");
      await assert.rejects(assertWithinQuota(ORGS.a, "call"), /closed/);
      await assert.rejects(meterAndCharge(ORGS.a, "EMAIL", 1), { name: "QuotaExceededError" });
      await assertWithinQuota(ORGS.b, "call");
    });

    await scenario("billing refusing, hanging or unreachable: stopped, nothing erased, a retry succeeds", async () => {
      const a = await tokens("a");
      const userId = await adminId("a");
      const before = await snapshot(db);
      const marked = { orgId: ORGS.a, rule: markRule, added: { AuditLog: 1 } };

      for (const failure of ["refusing", "not confirming", "unreachable", "hanging"]) {
        stripe.mode = failure === "refusing" ? "error500" : failure === "hanging" ? "hang" : "ok";
        process.env.BILLING_SERVICE_URL = failure === "unreachable" ? unreachable : servers.billing;
        let odd;
        if (failure === "not confirming") {
          odd = await listen((req, res) => res.end(JSON.stringify({ cancelled: "yes" })));
          process.env.BILLING_SERVICE_URL = urlOf(odd);
        }
        const started = Date.now();
        const res = await deleteOrg(a[0], { reason: "r" });
        const took = Date.now() - started;
        odd?.close();
        // Answered late, after crm has given up. A success, so that the SDK does not retry.
        for (const held of stripe.held.splice(0)) stripeAnswer(held, 200, { object: "subscription", status: "canceled" });
        assert.equal(res.status, 502, `billing ${failure}: ${res.status} ${res.text}`);
        assert.equal(res.body.error, "STRIPE_CANCEL_FAILED");
        assert.ok(!res.text.includes("cal070 fake"), "Stripe's text reaches the customer");
        if (failure === "hanging") assert.ok(took >= 19_000 && took < 30_000, `gave up after ${took} ms`);
        assertDatabase(before, await snapshot(db), marked, `billing ${failure}`);
        const status = await call("crm", "GET", "/api/privacy/status", { token: a[0] });
        assert.equal(status.status, 200, "the admin is still signed in");
        assert.ok(status.body.deletionRequestedAt, "the page can say it is unfinished");
        assert.equal((await call("crm", "GET", "/api/privacy/status", { token: a[1] })).status, 402, "a member is locked out");
        assert.equal((await call("crm", "GET", "/api/contacts", { token: a[0] })).status, 402, "the rest of the app is closed");
      }

      // Retry with a new login: login has no status check.
      stripe.mode = "missing";
      process.env.BILLING_SERVICE_URL = servers.billing;
      const again = (await login("a", 0)).body.token;
      const res = await deleteOrg(again, { reason: "r" });
      assert.equal(res.status, 200, res.text);
      const after = await snapshot(db);
      assertDatabase(before, after, { orgId: ORGS.a, rule: eraseRule, added: ERASED_ROWS }, "after the retry");
      assertAudit(before, after, ORGS.a, userId, ["GDPR_DELETE_REQUESTED", "GDPR_DELETE"], "r");
    });

    await scenario("the erase failing halfway: rolled back, webhook delivered, a retry succeeds", async () => {
      const a = await tokens("a");
      const userId = await adminId("a");
      const before = await snapshot(db);
      const res = await onFinalAudit("RAISE EXCEPTION 'cal070 forced';", () => deleteOrg(a[0]));
      assert.equal(res.status, 500, res.text);
      assert.equal(res.body.error, "GDPR_DELETE_UNFINISHED");
      assertDatabase(before, await snapshot(db), { orgId: ORGS.a, rule: markRule, added: { AuditLog: 1 } }, "rolled back");
      assert.deepEqual(stripe.calls, ["DELETE /v1/subscriptions/sub_a"]);
      assert.equal(delayed.length, 0);

      // Stripe then reports the cancellation.
      const Stripe = createRequire(require.resolve("../../services/billing-service/package.json"))("stripe");
      const payload = JSON.stringify({
        id: "evt_cal070", object: "event", type: "customer.subscription.deleted", livemode: false,
        data: { object: { id: "sub_a", object: "subscription", metadata: { organizationId: ORGS.a } } },
      });
      const released = [];
      const calling = await listen((req, res) => {
        released.push(req.url);
        res.end("{}");
      });
      process.env.CALLING_SERVICE_URL = urlOf(calling);
      const hook = await fetch(`${servers.billing}/api/billing/webhook`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "stripe-signature": new Stripe(process.env.STRIPE_SECRET_KEY).webhooks.generateTestHeaderString({
            payload,
            secret: process.env.STRIPE_WEBHOOK_SECRET,
          }),
        },
        body: payload,
      });
      calling.close();
      delete process.env.CALLING_SERVICE_URL;
      assert.equal(hook.status, 200, await hook.text());
      assert.deepEqual(released, ["/internal/numbers/release"]);

      stripe.mode = "alreadyCanceled";
      const afterHook = await snapshot(db);
      const retry = await deleteOrg(a[0]);
      assert.equal(retry.status, 200, retry.text);
      const after = await snapshot(db);
      assertDatabase(afterHook, after, { orgId: ORGS.a, rule: eraseRule, added: { ...ERASED_ROWS, AuditLog: 1 } }, "after the retry");
      assertAudit(before, after, ORGS.a, userId, ["GDPR_DELETE_REQUESTED", "GDPR_DELETE"], null);
    });

    await scenario("two requests at once: one deletion, one audit row of each kind", async () => {
      const a = await tokens("a");
      const userId = await adminId("a");
      const before = await snapshot(db);
      const [one, two] = await onFinalAudit("PERFORM pg_sleep(1.5);", () =>
        Promise.all([deleteOrg(a[0]), deleteOrg(a[0])]),
      );
      assert.equal(one.status, 200, one.text);
      assert.equal(two.status, 200, two.text);
      assert.equal(one.body.anonymisationHash, two.body.anonymisationHash, "one deletion");
      const after = await snapshot(db);
      assertAudit(before, after, ORGS.a, userId, ["GDPR_DELETE_REQUESTED", "GDPR_DELETE"], null);
      assertDatabase(before, after, { orgId: ORGS.a, rule: eraseRule, added: ERASED_ROWS }, "after both");
    });

    await scenario("rows written while and after it runs are erased, without blocking the writer", async () => {
      const a = await tokens("a");
      const before = await snapshot(db);
      const contact = (id) => ({
        data: { id, organizationId: ORGS.a, businessName: "late", phone: id, email: "late@example.test" },
      });
      let insertTook;
      // Paused right after the contacts are erased, so that a row committed now is missed.
      const res = await withTrigger('AFTER UPDATE ON "Contact"', "STATEMENT", "PERFORM pg_sleep(1.5);", async () => {
        const pending = deleteOrg(a[0]);
        await erasePausedNow();
        const started = Date.now();
        await db.contact.create(contact("late-during"));
        insertTook = Date.now() - started;
        return pending;
      });
      assert.equal(res.status, 200, res.text);
      assert.ok(insertTook < 1000, `the erase blocked an insert for ${insertTook} ms`);
      let row = await db.contact.findUnique({ where: { id: "late-during" } });
      assert.equal(row.businessName, "[DELETED]", "committed during the erase: the immediate second pass");
      assert.equal(row.email, null);

      await db.contact.create(contact("late-after"));
      assert.equal(delayed.length, 1);
      delayed[0]();
      for (let i = 0; i < 100; i++) {
        row = await db.contact.findUnique({ where: { id: "late-after" } });
        if (row.businessName === "[DELETED]") break;
        await sleep(50);
      }
      assert.equal(row.businessName, "[DELETED]", "the delayed pass");
      assertDatabase(
        before,
        await snapshot(db),
        { orgId: ORGS.a, rule: eraseRule, added: { ...ERASED_ROWS, Contact: 2 } },
        "after both passes",
      );
    });

    await scenario("eraseLateRows: refuses unmarked and unfinished, catches late rows, repeats safely", async () => {
      const a = await tokens("a");
      let before = await snapshot(db);
      assert.equal(await eraseLateRows(ORGS.b), false, "unmarked");
      assert.equal(await eraseLateRows("cal070-no-such-org"), false, "unknown");
      assertDatabase(before, await snapshot(db), {}, "unmarked organisation");

      stripe.mode = "error500";
      assert.equal((await deleteOrg(a[0])).status, 502);
      before = await snapshot(db);
      assert.equal(await eraseLateRows(ORGS.a), false, "marked but unfinished");
      assertDatabase(before, await snapshot(db), {}, "unfinished organisation");

      stripe.mode = "ok";
      assert.equal((await deleteOrg(a[0])).status, 200);

      const plan = await db.plan.findFirst();
      const { row, made } = makeSeeder(db, dmmf, plan.id, passwordHash);
      made.a = {};
      for (const model of ["User", "Campaign", "Lead", "Contact"]) {
        made.a[model] = await delegate(db, model).findMany({ where: { organizationId: ORGS.a } });
      }
      await row("Contact", "a", 7);
      await row("Lead", "a", 7);
      await row("CallLog", "a", 7);
      await row("Note", "a", 7, { deletedAt: null });
      await row("Task", "a", 7);
      await row("Deal", "a", 7);
      await row("CallSignal", "a", 7);
      await row("EmailTemplate", "a", 7);
      await row("Campaign", "a", 7, { status: "RUNNING" });
      await row("PublicApiKey", "a", 7);
      await row("GhlConnection", "a", 0);
      await row("GhlSyncEvent", "a", 7);
      await row("CalendarConnection", "a", 7);
      const claim = (id, channel, state, hoursAgo, more = {}) => db.contactAttempt.create({
        data: { id, stepKey: `${id}:+14165550188`, organizationId: ORGS.a, channel, state, destination: "+14165550188", claimedAt: new Date(Date.now() - hoursAgo * 3_600_000), ...more },
      });
      await claim("late-campaign", "CALL", "CLAIMED", 1, { stepKey: "lead:late:1", campaignId: "late-c" });
      await claim("late-open", "CALL", "UNKNOWN", 1);
      await claim("late-old", "CALL", "UNKNOWN", 25);
      await claim("late-done", "CALL", "ACCEPTED", 1);
      await claim("late-email", "EMAIL", "UNKNOWN", 1);
      await db.passwordResetToken.create({
        data: { userId: made.a.User[0].id, token: "late-token", expiresAt: PAST(1) },
      });

      before = await snapshot(db);
      assert.equal(await eraseLateRows(ORGS.a), true);
      const after = await snapshot(db);
      assertDatabase(before, after, { orgId: ORGS.a, rule: eraseRule }, "late rows");
      const claims = await db.contactAttempt.findMany({ where: { organizationId: ORGS.a }, orderBy: { id: "asc" } });
      assert.deepEqual(claims.map((c) => [c.id, c.stepKey]), [["late-campaign", "lead:late:1"], ["late-open", "late-open"]]);
      assert.ok(!JSON.stringify(claims).includes("4165550188"), "no number in a kept claim");

      assert.equal(await eraseLateRows(ORGS.a), true);
      const second = await snapshot(db);
      assertDatabase(after, second, {}, "second run changes nothing");

      // The daily pass (CAL-106) finds it by its record, for a month.
      await db.contact.create({
        data: { id: "late-daily", organizationId: ORGS.a, businessName: "late", phone: "late-daily", email: "l@example.test" },
      });
      const days = (n) => new Date(Date.now() + n * 86_400_000);
      assert.equal(await eraseRecentlyDeleted(days(31)), 0, "a month later");
      assert.equal((await db.contact.findUnique({ where: { id: "late-daily" } })).businessName, "late");
      before = await snapshot(db);
      stripe.calls.length = 0;
      stripe.cards = ["pm_late"];
      assert.equal(await eraseRecentlyDeleted(days(29)), 1);
      stripe.cards = [];
      assert.ok(stripe.calls.includes("POST /v1/payment_methods/pm_late/detach"), "a card saved since is removed");
      assertDatabase(before, await snapshot(db), { orgId: ORGS.a, rule: eraseRule }, "daily pass");
      assert.equal((await db.contact.findUnique({ where: { id: "late-daily" } })).businessName, "[DELETED]");

      // A record without the mark, as after an operator has called a deletion off: nothing is erased.
      await db.auditLog.create({
        data: { actorType: "TENANT_USER", actorId: "x", organizationId: ORGS.b, action: "GDPR_DELETE" },
      });
      before = await snapshot(db);
      assert.equal(await eraseRecentlyDeleted(), 2);
      assertDatabase(before, await snapshot(db), {}, "a record without the mark");

      // What is kept for a set time (retention.ts): only A's, and only once it is over.
      const KEPT_FOR_A_TIME = ["emailLog", "creditTransaction", "dunningState", "usageRecord", "auditLog"];
      const countOf = (organizationId) => Promise.all(KEPT_FOR_A_TIME.map((m) => db[m].count({ where: { organizationId } })));
      const consentOf = (organizationId) => db.lead.count({ where: { organizationId, consentGiven: true } });
      await eraseExpired(new Date("2026-12-01T00:00:00Z")); // the seeded rows are from January 2026
      assertDatabase(before, await snapshot(db), {}, "nothing before its time");
      const [mine, others] = [await countOf(ORGS.a), [await countOf(ORGS.b), await consentOf(ORGS.b)]];
      assert.ok(mine.every((n) => n > 0) && (await consentOf(ORGS.a)) > 0, `A has rows to erase: ${mine}`);
      const optedOut = await db.lead.count({ where: { organizationId: ORGS.a, doNotCall: true, phone: { not: null } } });
      await eraseExpired(days(8 * 366));
      assert.deepEqual([await countOf(ORGS.a), await consentOf(ORGS.a)], [[0, 0, 0, 0, 0], 0], "A's are gone");
      assert.deepEqual([await countOf(ORGS.b), await consentOf(ORGS.b)], others, "B's stay");
      assert.equal(await db.lead.count({ where: { organizationId: ORGS.a, doNotCall: true, phone: { not: null } } }), optedOut, "opt-outs keep their number");
    });

    await scenario("an admin of B naming A in body, query and headers only affects B", async () => {
      const a = await tokens("a");
      const b = await tokens("b");
      const userA = await adminId("a");
      const userB = await adminId("b");
      const naming = {
        path: `?organizationId=${ORGS.a}&orgId=${ORGS.a}&userId=${userA}`,
        headers: { "x-organization-id": ORGS.a, "x-user-id": userA, "x-user-role": "ADMIN" },
        body: { organizationId: ORGS.a, orgId: ORGS.a, userId: userA },
      };
      const status = await call("crm", "GET", `/api/privacy/status${naming.path}`, { token: b[0], headers: naming.headers });
      assert.ok(status.body.name.startsWith("b~"), "status shows B");
      const exported = await call("crm", "GET", `/api/privacy/export${naming.path}`, { token: b[0], headers: naming.headers });
      assert.equal(exported.status, 200);
      assert.ok(!exported.text.includes("~a~") && !/a~(Contact|Lead|Note|Campaign)~/.test(exported.text), "export holds A's data");

      const before = await snapshot(db);
      stripe.calls.length = 0;
      const res = await call("crm", "DELETE", `/api/privacy/delete${naming.path}`, {
        token: b[0],
        headers: naming.headers,
        body: { confirmation: "DELETE_MY_ORG", ...naming.body },
      });
      assert.equal(res.status, 200, res.text);
      const after = await snapshot(db);
      assertDatabase(before, after, { orgId: ORGS.b, rule: eraseRule, added: ERASED_ROWS }, "B deleted");
      assertAudit(before, after, ORGS.b, userB, ["GDPR_DELETE_REQUESTED", "GDPR_DELETE"], null);
      assert.deepEqual(stripe.calls, ["DELETE /v1/subscriptions/sub_b"]);
      for (let n = 0; n < 3; n++) assert.equal((await login("a", n)).status, 200, "A can still sign in");
      assert.equal((await call("crm", "GET", "/api/contacts", { token: a[0] })).status, 200);
    });

    await scenario("refused: not an admin, no token, wrong confirmation, impersonation; an overdue, suspended or cancelled one can be deleted", async () => {
      const a = await tokens("a");

      // An impersonation token as platform-service really issues it.
      await db.platformUser.create({
        data: { email: "ops@example.test", passwordHash, isSuperAdmin: true, name: "ops" },
      });
      const platform = await call("platform", "POST", "/api/platform/auth/login", {
        body: { email: "ops@example.test", password: PASSWORD },
      });
      assert.equal(platform.status, 200, platform.text);
      const issued = await call("platform", "POST", `/api/platform/impersonate/${ORGS.a}`, {
        token: platform.body.token,
        body: {},
      });
      assert.equal(issued.status, 200, issued.text);
      const impersonation = issued.body.accessToken;
      assert.ok(jwt.decode(impersonation).impersonatedBy, "it carries impersonatedBy");
      assert.equal(jwt.decode(impersonation).role, "ADMIN");
      const works = await call("crm", "GET", "/api/privacy/status", { token: impersonation });
      assert.equal(works.status, 200, "the impersonation token is otherwise valid");

      // The cancel route has no login: it must not cancel a live customer.
      const live = await call("billing", "POST", "/internal/deletion/cancel-subscription", { body: { orgId: ORGS.a } });
      assert.equal(live.status, 409, "cancel route, organisation not marked");

      const before = await snapshot(db);
      const forged = jwt.sign(jwt.decode(a[0]), "not-the-secret");
      const cases = [
        ["a member", 403, a[1], {}],
        ["a viewer", 403, a[2], {}],
        ["no token", 401, undefined, {}],
        ["a forged token", 401, forged, {}],
        ["impersonation", 403, impersonation, {}],
        ["no confirmation", 400, a[0], { body: {} }],
        ["wrong confirmation", 400, a[0], { body: { confirmation: "delete_my_org" } }],
        ["confirmation in the query only", 400, a[0], { body: {}, path: "?confirmation=DELETE_MY_ORG" }],
        ["a null reason", 400, a[0], { body: { confirmation: "DELETE_MY_ORG", reason: null } }],
        ["a reason that is too long", 400, a[0], { body: { confirmation: "DELETE_MY_ORG", reason: "x".repeat(501) } }],
        ["no body", 400, a[0], { body: undefined }],
      ];
      for (const [who, status, token, request] of cases) {
        const res = await call("crm", "DELETE", `/api/privacy/delete${request.path ?? ""}`, {
          token,
          body: "body" in request ? request.body : { confirmation: "DELETE_MY_ORG" },
        });
        assert.equal(res.status, status, `${who}: ${res.status} ${res.text}`);
        assertDatabase(before, await snapshot(db), {}, who);
      }
      for (const status of ["PAST_DUE", "SUSPENDED", "CANCELED"]) {
        await db.organization.update({ where: { id: ORGS.a }, data: { status } });
        const blocked = await snapshot(db);
        assert.equal((await deleteOrg(a[1])).status, 402, `a member, ${status}`);
        assertDatabase(blocked, await snapshot(db), {}, status);
        assert.equal((await call("crm", "GET", "/api/privacy/export", { token: a[0] })).status, 200, `export, ${status}`);
      }
      assert.deepEqual(stripe.calls.filter((c) => !c.startsWith("GET")), [], "no change at Stripe");

      for (const status of ["PAST_DUE", "SUSPENDED", "CANCELED"]) {
        await reset();
        const [admin] = await tokens("a");
        await db.organization.update({ where: { id: ORGS.a }, data: { status } });
        const blocked = await snapshot(db);
        assert.equal((await deleteOrg(admin)).status, 200, `an admin, ${status}`);
        assertDatabase(blocked, await snapshot(db), { orgId: ORGS.a, rule: eraseRule, added: ERASED_ROWS }, `deleted, ${status}`);
      }
    });

    assert.deepEqual(refusedConnections, [], "connections that would have left this machine");
  } catch (err) {
    failures.push("outside a scenario");
    console.error(err.stack ?? err);
  } finally {
    globalThis.setTimeout = realSetTimeout;
    try {
      await truncate();
      await db.$executeRawUnsafe(`ALTER DATABASE "${database}" RESET timezone`);
    } finally {
      await db.$disconnect();
    }
  }
  if (failures.length) console.error(`${PREFIX}: ${failures.length} failed: ${failures.join("; ")}`);
  // The services' queue clients keep trying to reach Redis, so the process is ended here.
  process.exit(failures.length ? 1 : 0);
}

if (process.env.CAL070_CHECK_CHILD === "1") {
  await child();
} else {
  parent();
}

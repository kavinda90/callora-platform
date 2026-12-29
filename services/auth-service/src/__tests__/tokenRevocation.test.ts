/**
 * CAL-061 — revoked logins in auth-service: requireAuth and the /api/me check,
 * through the real routers. Criteria 1-5, 9 and 10.
 */
import { describe, it, expect, afterEach, vi } from "vitest";
import { buildApp, call } from "./helpers/http";
import { seedUser, tokenFor } from "./helpers/fixtures";
import { db } from "./helpers/fakeDb";

const app = buildApp();

type Seeded = Awaited<ReturnType<typeof seedUser>>;

/** Every Prisma call made since the last `clearCalls`, as "model.method". */
function prismaCalls(): string[] {
  return Object.entries(db.tables).flatMap(([model, table]) => table.calls.map((c) => `${model}.${c.op}`));
}
function clearCalls(): void {
  for (const table of Object.values(db.tables)) table.calls = [];
  vi.mocked(fetch).mockClear();
}

/** A tenant that can start provisioning, so /provisioning/start would reach calling-service. */
async function seedTenant(opts: Parameters<typeof seedUser>[0] = {}) {
  const seeded = await seedUser(opts);
  seeded.org.aiSystemPrompt = "p".repeat(60);
  db.tables.organization.rows.find((o) => o.id === seeded.org.id)!.aiSystemPrompt = "p".repeat(60);
  await db.prisma.tenantProvisioning.create({
    data: { organizationId: seeded.org.id, status: "PENDING", defaultPaymentMethodId: "pm_1" },
  });
  return seeded;
}

const ROUTES = [
  { name: "POST /api/developer/keys (requireAuth)", method: "POST", path: "/api/developer/keys", body: { name: "CI" }, ok: 201 },
  { name: "GET /api/auth/me (requireAuth)", method: "GET", path: "/api/auth/me", body: undefined, ok: 200 },
  { name: "POST /api/me/provisioning/start", method: "POST", path: "/api/me/provisioning/start", body: {}, ok: 200 },
  { name: "GET /api/me/status", method: "GET", path: "/api/me/status", body: undefined, ok: 200 },
] as const;

/** Tokens that must be refused. The user's stored tokenVersion is 2 unless `stored` says otherwise. */
const REFUSED: { label: string; claims: Record<string, unknown>; queried: boolean; stored?: number }[] = [
  { label: "an older tokenVersion", claims: { tokenVersion: 1 }, queried: true },
  { label: "a newer tokenVersion", claims: { tokenVersion: 3 }, queried: true },
  { label: "a role that is not the user's", claims: { role: "MEMBER" }, queried: true },
  { label: "an unknown userId", claims: { userId: "nobody" }, queried: true },
  { label: "no userId", claims: { userId: undefined }, queried: false },
  // Stored version 0, so "missing means 0" would be accepted.
  { label: "no tokenVersion", claims: { tokenVersion: undefined }, queried: false, stored: 0 },
  { label: "a non-numeric tokenVersion", claims: { tokenVersion: "0" }, queried: false, stored: 0 },
];

const sign = (s: Seeded, claims: Record<string, unknown> = {}) =>
  tokenFor(s.user, { tokenVersion: s.user.tokenVersion, claims });

afterEach(() => vi.restoreAllMocks());

describe.each(ROUTES)("$name", ({ method, path, body, ok }) => {
  const send = (token: string) => call(app, method, path, { token, body });

  it.each(REFUSED)("refuses $label with 401 and does nothing else", async ({ claims, queried, stored = 2 }) => {
    const tenant = await seedTenant({ tokenVersion: stored });
    expect((await send(sign(tenant))).status).toBe(ok);
    clearCalls();

    const res = await send(sign(tenant, claims));

    expect(res.status).toBe(401);
    expect(res.body).toEqual({ error: "Unauthorized: Token revoked" });
    expect(prismaCalls()).toEqual(queried ? ["user.findUnique"] : []);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("refuses someone who was removed from the team, even if nothing else changed (CAL-259)", async () => {
    const tenant = await seedTenant();
    expect((await send(sign(tenant))).status).toBe(ok);
    db.tables.user.rows.find((u) => u.id === tenant.user.id)!.deletedAt = new Date();
    clearCalls();

    const res = await send(sign(tenant));

    expect(res.status).toBe(401);
    expect(res.body).toEqual({ error: "Unauthorized: Token revoked" });
    expect(prismaCalls()).toEqual(["user.findUnique"]);
  });

  it("refuses org A's user naming org B, without querying org B", async () => {
    const a = await seedTenant();
    const b = await seedTenant();
    expect((await send(sign(a))).status).toBe(ok);
    clearCalls();

    const res = await send(sign(a, { organizationId: b.org.id }));

    expect(res.status).toBe(401);
    expect(prismaCalls()).toEqual(["user.findUnique"]);
    expect(JSON.stringify(Object.values(db.tables).map((t) => t.calls))).not.toContain(b.org.id);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("answers 503 with a generic message when the user lookup fails", async () => {
    const tenant = await seedTenant();
    expect((await send(sign(tenant))).status).toBe(ok);
    clearCalls();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const lookup = vi.spyOn(db.tables.user, "findUnique").mockRejectedValueOnce(new Error("MARKER-db"));

    const res = await send(sign(tenant));

    expect(lookup).toHaveBeenCalledTimes(1);
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ error: "Service temporarily unavailable" });
    expect(prismaCalls()).toEqual([]);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("refuses the same token on the next request once the version is bumped", async () => {
    const tenant = await seedTenant();
    const token = sign(tenant);
    expect((await send(token)).status).toBe(ok);

    db.tables.user.rows.find((u) => u.id === tenant.user.id)!.tokenVersion += 1;

    expect((await send(token)).status).toBe(401);
  });
});

describe("requireAuth org-status and email rules are unchanged", () => {
  const BLOCKED = "Account suspended. Please update your billing or contact support.";

  it.each(["SUSPENDED", "CANCELED"] as const)("402 with the single message for %s", async (orgStatus) => {
    const s = await seedUser({ orgStatus });
    const res = await call(app, "GET", "/api/auth/me", { token: sign(s) });
    expect(res.status).toBe(402);
    expect(res.body).toEqual({ error: BLOCKED });
  });

  it("admits PAST_DUE", async () => {
    const s = await seedUser({ orgStatus: "PAST_DUE" });
    expect((await call(app, "GET", "/api/auth/me", { token: sign(s) })).status).toBe(200);
  });

  it("answers 403 to an unverified user, before the org-status rule", async () => {
    const s = await seedUser({ emailVerified: false, orgStatus: "SUSPENDED" });
    const res = await call(app, "GET", "/api/auth/me", { token: sign(s) });
    expect(res.status).toBe(403);
    expect(res.body.error).toBe("EMAIL_NOT_VERIFIED");
  });

  it("requireAuthAllowUnverified still checks revocation and org status", async () => {
    const s = await seedUser({ emailVerified: false, tokenVersion: 1 });
    const resend = (token: string) => call(app, "POST", "/api/auth/resend-verify", { token });
    expect((await resend(sign(s))).status).toBe(200);
    expect((await resend(tokenFor(s.user, { tokenVersion: 0 }))).status).toBe(401);
    db.tables.organization.rows[0].status = "CANCELED";
    expect((await resend(sign(s))).status).toBe(402);
  });
});

describe("/api/me admits every org status with a current token (criterion 9)", () => {
  it.each(["PAST_DUE", "SUSPENDED", "CANCELED"] as const)("200 for %s, verified or not", async (orgStatus) => {
    const s = await seedUser({ orgStatus, emailVerified: false });
    const res = await call(app, "GET", "/api/me/status", { token: sign(s) });
    expect(res.status).toBe(200);
    expect(res.body.orgStatus).toBe(orgStatus);
  });

  it.each([
    ["PAST_DUE", "TRIALING", true],
    ["PAST_DUE", "PAST_DUE", false],
    ["TRIAL", "TRIALING", false],
  ] as const)("%s with a subscription that is %s: trialEnded is %s (CAL-076)", async (orgStatus, status, trialEnded) => {
    const s = await seedUser({ orgStatus });
    await db.prisma.subscription.create({ data: { organizationId: s.org.id, status, stripeSubscriptionId: null } });
    expect((await call(app, "GET", "/api/me/status", { token: sign(s) })).body.trialEnded).toBe(trialEnded);
  });
});

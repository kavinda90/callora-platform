import { describe, it, expect } from "vitest";
import { buildApp, call } from "./helpers/http";
import { seedUser, tokenFor } from "./helpers/fixtures";

const app = buildApp();
// GET /api/auth/me is behind requireAuth; POST /api/auth/resend-verify is behind
// requireAuthAllowUnverified. Both share the same middleware factory.
const ME = "/api/auth/me";

describe("requireAuth", () => {
  it("accepts a valid token and returns only the caller's own user", async () => {
    const { user } = await seedUser({ email: "me@acme.test" });
    await seedUser({ email: "other@other.test" }); // second tenant

    const res = await call(app, "GET", ME, { token: tokenFor(user) });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ id: user.id, email: "me@acme.test", organizationId: user.organizationId });
  });

  it("rejects a request with no Authorization header", async () => {
    const res = await call(app, "GET", ME);
    expect(res.status).toBe(401);
  });

  it("rejects a non-Bearer Authorization header", async () => {
    const { user } = await seedUser();
    const res = await call(app, "GET", ME, { headers: { authorization: `Basic ${tokenFor(user)}` } });
    expect(res.status).toBe(401);
  });

  it("rejects a token signed with a different secret", async () => {
    const { user } = await seedUser();
    const res = await call(app, "GET", ME, { token: tokenFor(user, { secret: "attacker-secret" }) });
    expect(res.status).toBe(401);
  });

  it('rejects a token signed with the legacy "fallback_secret" when a real secret is configured', async () => {
    const { user } = await seedUser();
    const res = await call(app, "GET", ME, { token: tokenFor(user, { secret: "fallback_secret" }) });
    expect(res.status).toBe(401);
  });

  it("fails closed with 500 when NEXTAUTH_SECRET is missing, even for a fallback-signed token (CAL-019)", async () => {
    const { user } = await seedUser();
    const saved = process.env.NEXTAUTH_SECRET;
    delete process.env.NEXTAUTH_SECRET;
    try {
      const forged = await call(app, "GET", ME, { token: tokenFor(user, { secret: "fallback_secret" }) });
      const real = await call(app, "GET", ME, { token: tokenFor(user, { secret: saved }) });
      expect(forged.status).toBe(500);
      expect(real.status).toBe(500);
      expect(forged.body).not.toHaveProperty("id");
    } finally {
      process.env.NEXTAUTH_SECRET = saved;
    }
  });

  it("rejects an expired token", async () => {
    const { user } = await seedUser();
    const res = await call(app, "GET", ME, { token: tokenFor(user, { expiresIn: -10 }) });
    expect(res.status).toBe(401);
  });

  it("rejects a revoked token (tokenVersion older than the user's)", async () => {
    const { user } = await seedUser({ tokenVersion: 2 });
    const res = await call(app, "GET", ME, { token: tokenFor(user, { tokenVersion: 1 }) });

    expect(res.status).toBe(401);
    expect(res.body.error).toMatch(/revoked/i);
  });

  it("rejects a token for a user that no longer exists", async () => {
    const { user } = await seedUser();
    const ghost = { ...user, id: "deleted-user-id" };
    const res = await call(app, "GET", ME, { token: tokenFor(ghost) });
    expect(res.status).toBe(401);
  });

  it("returns 403 EMAIL_NOT_VERIFIED for unverified users on protected routes", async () => {
    const { user } = await seedUser({ emailVerified: false });
    const res = await call(app, "GET", ME, { token: tokenFor(user) });

    expect(res.status).toBe(403);
    expect(res.body.error).toBe("EMAIL_NOT_VERIFIED");
  });

  it("lets unverified users reach routes that use requireAuthAllowUnverified", async () => {
    const { user } = await seedUser({ emailVerified: false });
    const res = await call(app, "POST", "/api/auth/resend-verify", { token: tokenFor(user) });
    expect(res.status).toBe(200);
  });

  it.each(["SUSPENDED", "CANCELED"] as const)("returns 402 for %s organizations", async (orgStatus) => {
    const { user } = await seedUser({ orgStatus });
    const res = await call(app, "GET", ME, { token: tokenFor(user) });
    expect(res.status).toBe(402);
  });

  it.each(["TRIAL", "ACTIVE", "PAST_DUE"] as const)("allows %s organizations", async (orgStatus) => {
    const { user } = await seedUser({ orgStatus });
    const res = await call(app, "GET", ME, { token: tokenFor(user) });
    expect(res.status).toBe(200);
  });
});

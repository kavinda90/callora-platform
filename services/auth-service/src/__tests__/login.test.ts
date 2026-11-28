import { describe, it, expect } from "vitest";
import jwt from "jsonwebtoken";
import { buildApp, call } from "./helpers/http";
import { seedUser, SECRET } from "./helpers/fixtures";

const app = buildApp();

describe("POST /api/auth/login", () => {
  it("returns a JWT signed with NEXTAUTH_SECRET carrying identity, role and tokenVersion", async () => {
    const { user, password } = await seedUser({ role: "MEMBER", tokenVersion: 3 });

    const res = await call(app, "POST", "/api/auth/login", { body: { email: user.email, password } });

    expect(res.status).toBe(200);
    const claims = jwt.verify(res.body.token, SECRET) as Record<string, unknown>;
    expect(claims).toMatchObject({
      userId: user.id,
      organizationId: user.organizationId,
      email: user.email,
      role: "MEMBER",
      tokenVersion: 3,
    });
    expect(claims.exp).toBeTypeOf("number");
    expect(res.body.user).toMatchObject({ id: user.id, organizationId: user.organizationId, role: "MEMBER" });
  });

  it("never returns the password hash", async () => {
    const { user, password } = await seedUser();
    const res = await call(app, "POST", "/api/auth/login", { body: { email: user.email, password } });

    expect(res.status).toBe(200);
    expect(JSON.stringify(res.body)).not.toContain(user.password);
    expect(res.body.user).not.toHaveProperty("password");
  });

  it("gives the same 401 for a wrong password and an unknown email (no account enumeration)", async () => {
    const { user } = await seedUser();

    const wrongPw = await call(app, "POST", "/api/auth/login", {
      body: { email: user.email, password: "Wrong-Password-1" },
    });
    const unknown = await call(app, "POST", "/api/auth/login", {
      body: { email: "nobody@acme.test", password: "Wrong-Password-1" },
    });

    expect(wrongPw.status).toBe(401);
    expect(unknown.status).toBe(401);
    expect(wrongPw.body).toEqual(unknown.body);
    expect(wrongPw.body.token).toBeUndefined();
  });

  it("blocks unverified emails with 403 EMAIL_NOT_VERIFIED and issues no token", async () => {
    const { user, password } = await seedUser({ emailVerified: false });
    const res = await call(app, "POST", "/api/auth/login", { body: { email: user.email, password } });

    expect(res.status).toBe(403);
    expect(res.body.error).toBe("EMAIL_NOT_VERIFIED");
    expect(res.body.token).toBeUndefined();
  });

  it("only reveals the unverified state after the password is correct", async () => {
    const { user } = await seedUser({ emailVerified: false });
    const res = await call(app, "POST", "/api/auth/login", {
      body: { email: user.email, password: "Wrong-Password-1" },
    });
    expect(res.status).toBe(401);
  });
});

import { describe, it, expect, vi } from "vitest";
import bcrypt from "bcryptjs";
import { buildApp, call } from "./helpers/http";
import { seedUser, tokenFor, STRONG_PASSWORD } from "./helpers/fixtures";
import { db } from "./helpers/fakeDb";
import { sentEmails } from "./helpers/setup";

const app = buildApp();
const NEW_PASSWORD = "Brand-New-Pass-42";

async function requestReset(email: string): Promise<string> {
  const res = await call(app, "POST", "/api/auth/forgot-password", { body: { email } });
  expect(res.status).toBe(200);
  const url = sentEmails.filter((e) => e.template === "passwordReset").at(-1)?.data.resetUrl as string;
  return new URL(url).searchParams.get("token")!;
}

describe("POST /api/auth/forgot-password", () => {
  it("answers an unknown email exactly like a known one, without creating a token or sending email", async () => {
    const { user } = await seedUser();

    const unknown = await call(app, "POST", "/api/auth/forgot-password", { body: { email: "nobody@acme.test" } });
    expect(unknown.status).toBe(200);
    expect(db.tables.passwordResetToken.rows).toHaveLength(0);
    expect(sentEmails).toHaveLength(0);

    const known = await call(app, "POST", "/api/auth/forgot-password", { body: { email: user.email } });
    expect(known.status).toBe(200);
    expect(known.body).toEqual(unknown.body);
  });

  it("creates one random, unused token that expires in about an hour and emails it to the user", async () => {
    const { user } = await seedUser();
    const before = Date.now();

    const token = await requestReset(user.email);

    const rows = db.tables.passwordResetToken.rows;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ userId: user.id, used: false });
    expect(token).toMatch(/^[0-9a-f]{64}$/);
    const ttl = rows[0].expiresAt.getTime() - before;
    expect(ttl).toBeGreaterThan(55 * 60_000);
    expect(ttl).toBeLessThanOrEqual(61 * 60_000);
    expect(sentEmails).toEqual([expect.objectContaining({ template: "passwordReset", to: user.email })]);
  });

  it("issues a different token on every request", async () => {
    const { user } = await seedUser();
    const a = await requestReset(user.email);
    const b = await requestReset(user.email);
    expect(a).not.toBe(b);
  });
});

describe("POST /api/auth/reset-password", () => {
  it("stores the new password as a bcrypt hash, bumps tokenVersion and marks the token used", async () => {
    const { user } = await seedUser({ tokenVersion: 0 });
    const token = await requestReset(user.email);

    const res = await call(app, "POST", "/api/auth/reset-password", { body: { token, newPassword: NEW_PASSWORD } });

    expect(res.status).toBe(200);
    const stored = db.tables.user.rows.find((u) => u.id === user.id)!;
    expect(stored.password).not.toBe(NEW_PASSWORD);
    expect(await bcrypt.compare(NEW_PASSWORD, stored.password)).toBe(true);
    expect(await bcrypt.compare(STRONG_PASSWORD, stored.password)).toBe(false);
    expect(stored.tokenVersion).toBe(1);
    expect(db.tables.passwordResetToken.rows[0].used).toBe(true);
  });

  it("is single-use: the same token cannot reset the password twice", async () => {
    const { user } = await seedUser();
    const token = await requestReset(user.email);

    const first = await call(app, "POST", "/api/auth/reset-password", { body: { token, newPassword: NEW_PASSWORD } });
    const second = await call(app, "POST", "/api/auth/reset-password", {
      body: { token, newPassword: "Attacker-Pass-77" },
    });

    expect(first.status).toBe(200);
    expect(second.status).toBe(400);
    const stored = db.tables.user.rows.find((u) => u.id === user.id)!;
    expect(await bcrypt.compare(NEW_PASSWORD, stored.password)).toBe(true);
  });

  it("rejects an expired token and leaves the password unchanged", async () => {
    const { user } = await seedUser();
    const token = await requestReset(user.email);
    db.tables.passwordResetToken.rows[0].expiresAt = new Date(Date.now() - 1000);

    const res = await call(app, "POST", "/api/auth/reset-password", { body: { token, newPassword: NEW_PASSWORD } });

    expect(res.status).toBe(400);
    const stored = db.tables.user.rows.find((u) => u.id === user.id)!;
    expect(await bcrypt.compare(STRONG_PASSWORD, stored.password)).toBe(true);
    expect(stored.tokenVersion).toBe(0);
  });

  it("rejects an unknown token", async () => {
    await seedUser();
    const res = await call(app, "POST", "/api/auth/reset-password", {
      body: { token: "f".repeat(64), newPassword: NEW_PASSWORD },
    });
    expect(res.status).toBe(400);
  });

  it("rejects a weak new password without consuming the token", async () => {
    const { user } = await seedUser();
    const token = await requestReset(user.email);

    const res = await call(app, "POST", "/api/auth/reset-password", { body: { token, newPassword: "password" } });

    expect(res.status).toBe(400);
    expect(res.body.error).toBe("WEAK_PASSWORD");
    expect(db.tables.passwordResetToken.rows[0].used).toBe(false);
  });

  it("revokes sessions: a JWT issued before the reset is rejected afterwards", async () => {
    const { user } = await seedUser({ tokenVersion: 0 });
    const oldJwt = tokenFor(user, { tokenVersion: 0 });
    expect((await call(app, "GET", "/api/auth/me", { token: oldJwt })).status).toBe(200);

    const token = await requestReset(user.email);
    await call(app, "POST", "/api/auth/reset-password", { body: { token, newPassword: NEW_PASSWORD } });

    expect((await call(app, "GET", "/api/auth/me", { token: oldJwt })).status).toBe(401);
  });

  it("lets the user log in with the new password and not the old one", async () => {
    const { user } = await seedUser();
    const token = await requestReset(user.email);
    await call(app, "POST", "/api/auth/reset-password", { body: { token, newPassword: NEW_PASSWORD } });

    const oldLogin = await call(app, "POST", "/api/auth/login", { body: { email: user.email, password: STRONG_PASSWORD } });
    const newLogin = await call(app, "POST", "/api/auth/login", { body: { email: user.email, password: NEW_PASSWORD } });

    expect(oldLogin.status).toBe(401);
    expect(newLogin.status).toBe(200);
  });

  it("other outstanding reset tokens stop working once the password is reset", async () => {
    const { user } = await seedUser();
    const first = await requestReset(user.email);
    const second = await requestReset(user.email);

    await call(app, "POST", "/api/auth/reset-password", { body: { token: second, newPassword: NEW_PASSWORD } });
    const replay = await call(app, "POST", "/api/auth/reset-password", {
      body: { token: first, newPassword: "Attacker-Pass-77" },
    });

    expect(replay.status).toBe(400);
  });

  it.each(["the same link", "two links"])("of two resets at the same moment with %s, one counts", async (which) => {
    const { user } = await seedUser();
    const first = await requestReset(user.email);
    const second = which === "two links" ? await requestReset(user.email) : first;
    const passwords = [NEW_PASSWORD, "Attacker-Pass-77"];
    const answers = await Promise.all(
      [first, second].map((token, i) => call(app, "POST", "/api/auth/reset-password", { body: { token, newPassword: passwords[i] } })),
    );
    expect(answers.map((a) => a.status).sort()).toEqual([200, 400]);
    const stored = db.tables.user.rows.find((u) => u.id === user.id)!;
    expect(await bcrypt.compare(passwords[answers.findIndex((a) => a.status === 200)], stored.password)).toBe(true);
    expect(stored.tokenVersion).toBe(1);
  });

  it("changes the user before any link: two resets would block each other the other way round", async () => {
    const { user } = await seedUser();
    const token = await requestReset(user.email);
    const lock = vi.spyOn(db.prisma.user, "update");
    const claim = vi.spyOn(db.prisma.passwordResetToken, "updateMany");
    await call(app, "POST", "/api/auth/reset-password", { body: { token, newPassword: NEW_PASSWORD } });
    expect(lock.mock.invocationCallOrder[0]).toBeLessThan(claim.mock.invocationCallOrder[0]);
    lock.mockRestore();
    claim.mockRestore();
  });

  it("leaves the links of other users alone", async () => {
    const { user } = await seedUser();
    const other = await seedUser({ email: "other@acme.test" });
    const theirs = await requestReset(other.user.email);
    const mine = await requestReset(user.email);
    await call(app, "POST", "/api/auth/reset-password", { body: { token: mine, newPassword: NEW_PASSWORD } });
    expect((await call(app, "POST", "/api/auth/reset-password", { body: { token: theirs, newPassword: NEW_PASSWORD } })).status).toBe(200);
  });

  it("the stored value is no link", async () => {
    const { user } = await seedUser();
    await requestReset(user.email);
    const { token } = db.tables.passwordResetToken.rows[0];
    expect((await call(app, "POST", "/api/auth/reset-password", { body: { token, newPassword: NEW_PASSWORD } })).status).toBe(400);
  });

  it("reset tokens are stored hashed, not in plain text", async () => {
    const { user } = await seedUser();
    const token = await requestReset(user.email);
    expect(db.tables.passwordResetToken.rows[0].token).not.toBe(token);
  });
});

describe("someone who was removed from the team (CAL-259)", () => {
  const remove = (id: string) => void (db.tables.user.rows.find((u) => u.id === id)!.deletedAt = new Date());

  it("can't sign in, and is told what an unknown address is told", async () => {
    const { user } = await seedUser();
    const signIn = (email: string) => call(app, "POST", "/api/auth/login", { body: { email, password: STRONG_PASSWORD } });
    expect((await signIn(user.email)).status).toBe(200);
    remove(user.id);
    const res = await signIn(user.email);
    expect(res.status).toBe(401);
    expect(res).toEqual(await signIn("nobody@example.test"));
  });

  it("gets no reset link", async () => {
    const { user } = await seedUser();
    remove(user.id);
    const sent = sentEmails.length;
    const res = await call(app, "POST", "/api/auth/forgot-password", { body: { email: user.email } });
    expect(res.status).toBe(200);
    expect(sentEmails.length).toBe(sent);
    expect(db.tables.passwordResetToken.rows).toHaveLength(0);
  });

  it("gets no new verification email", async () => {
    const { user } = await seedUser({ emailVerified: false });
    remove(user.id);
    const row = () => ({ ...db.tables.user.rows.find((u) => u.id === user.id)! });
    const [before, sent] = [row(), sentEmails.length];
    const res = await call(app, "POST", "/api/auth/resend-verification", { body: { email: user.email } });
    expect(res.status).toBe(200);
    expect(sentEmails.length).toBe(sent);
    expect(row()).toEqual(before);
  });

  it("can't use a link that was sent before", async () => {
    const { user } = await seedUser();
    const token = await requestReset(user.email);
    remove(user.id);
    const before = { ...db.tables.user.rows.find((u) => u.id === user.id)! };
    const res = await call(app, "POST", "/api/auth/reset-password", { body: { token, newPassword: NEW_PASSWORD } });
    expect(res.status).toBe(400);
    expect(db.tables.user.rows.find((u) => u.id === user.id)).toEqual(before);
  });
});

import { describe, it, expect, beforeEach } from "vitest";
import bcrypt from "bcryptjs";
import { createHash } from "node:crypto";
import { buildApp, call } from "./helpers/http";
import { seedUser, STRONG_PASSWORD } from "./helpers/fixtures";
import { db } from "./helpers/fakeDb";
import { sentEmails } from "./helpers/setup";

const app = buildApp();
const body = (overrides: Record<string, unknown> = {}) => ({
  email: "founder@newco.test",
  password: STRONG_PASSWORD,
  name: "Founder",
  orgName: "NewCo",
  ...overrides,
});

describe("POST /api/auth/register", () => {
  beforeEach(async () => {
    await db.prisma.plan.create({ data: { tier: "FREE", seatLimit: 1 } });
  });

  it("creates a TRIAL org with the new user as an unverified ADMIN and a TRIALING subscription", async () => {
    const res = await call(app, "POST", "/api/auth/register", { body: body() });

    expect(res.status).toBe(201);
    const user = db.tables.user.rows[0];
    const org = db.tables.organization.rows.find((o) => o.id === user.organizationId)!;
    expect(user).toMatchObject({ email: "founder@newco.test", role: "ADMIN", emailVerified: false });
    expect(org.status).toBe("TRIAL");
    expect(db.tables.subscription.rows[0]).toMatchObject({ organizationId: org.id, status: "TRIALING" });
    expect(await bcrypt.compare(STRONG_PASSWORD, user.password)).toBe(true);
  });

  it("stores only a SHA-256 hash of the email-verification token", async () => {
    await call(app, "POST", "/api/auth/register", { body: body() });

    const verifyUrl = sentEmails.find((e) => e.template === "verifyEmail")!.data.verifyUrl as string;
    const raw = new URL(verifyUrl).searchParams.get("token")!;
    const user = db.tables.user.rows[0];
    expect(user.verifyToken).not.toBe(raw);
    expect(user.verifyToken).toBe(createHash("sha256").update(raw).digest("hex"));
  });

  it("rejects a weak password without creating anything", async () => {
    const res = await call(app, "POST", "/api/auth/register", { body: body({ password: "password1" }) });

    expect(res.status).toBe(400);
    expect(res.body.error).toBe("WEAK_PASSWORD");
    expect(db.tables.user.rows).toHaveLength(0);
    expect(db.tables.organization.rows).toHaveLength(0);
  });

  it("rejects an email that is already registered", async () => {
    await seedUser({ email: "founder@newco.test" });
    const res = await call(app, "POST", "/api/auth/register", { body: body() });

    expect(res.status).toBe(400);
    expect(db.tables.user.rows).toHaveLength(1);
  });

  it("rejects missing fields", async () => {
    const res = await call(app, "POST", "/api/auth/register", { body: { email: "x@y.test" } });
    expect(res.status).toBe(400);
  });

  it("ignores a client-supplied role — new signups are always ADMIN of their own new org", async () => {
    const existing = await seedUser();
    await call(app, "POST", "/api/auth/register", {
      body: { ...body(), role: "SUPER_ADMIN", organizationId: existing.org.id },
    });

    const created = db.tables.user.rows.find((u) => u.email === "founder@newco.test")!;
    expect(created.role).toBe("ADMIN");
    expect(created.organizationId).not.toBe(existing.org.id);
  });
});

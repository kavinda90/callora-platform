import { describe, it, expect } from "vitest";
import { buildApp, call } from "./helpers/http";
import { seedUser, tokenFor } from "./helpers/fixtures";
import { db } from "./helpers/fakeDb";

const app = buildApp();

describe("developer API keys — role checks and tenant scoping", () => {
  it.each(["MEMBER", "VIEWER"] as const)("forbids a %s from creating an API key", async (role) => {
    const { user } = await seedUser({ role });
    const res = await call(app, "POST", "/api/developer/keys", { token: tokenFor(user), body: { name: "CI" } });

    expect(res.status).toBe(403);
    expect(db.tables.publicApiKey.rows).toHaveLength(0);
  });

  it("lets an ADMIN create a key, returns the raw key once and stores only its hash", async () => {
    const { user } = await seedUser({ role: "ADMIN" });
    const res = await call(app, "POST", "/api/developer/keys", { token: tokenFor(user), body: { name: "CI" } });

    expect(res.status).toBe(201);
    const row = db.tables.publicApiKey.rows[0];
    expect(row.organizationId).toBe(user.organizationId);
    const raw = JSON.stringify(res.body).match(/cal_[0-9a-f]{64}/)?.[0];
    expect(raw).toBeDefined();
    expect(JSON.stringify(row)).not.toContain(raw!);
  });

  it("never returns another tenant's keys in the list", async () => {
    const a = await seedUser({ role: "ADMIN" });
    const b = await seedUser({ role: "ADMIN" });
    await call(app, "POST", "/api/developer/keys", { token: tokenFor(a.user), body: { name: "A-key" } });
    await call(app, "POST", "/api/developer/keys", { token: tokenFor(b.user), body: { name: "B-key" } });

    const res = await call(app, "GET", "/api/developer/keys", { token: tokenFor(b.user) });

    expect(res.status).toBe(200);
    expect(res.body.map((k: { name: string }) => k.name)).toEqual(["B-key"]);
    expect(JSON.stringify(res.body)).not.toMatch(/keyHash|cal_[0-9a-f]{64}/);
  });

  it("does not let an ADMIN of one tenant revoke another tenant's key", async () => {
    const a = await seedUser({ role: "ADMIN" });
    const b = await seedUser({ role: "ADMIN" });
    await call(app, "POST", "/api/developer/keys", { token: tokenFor(a.user), body: { name: "A-key" } });
    const aKeyId = db.tables.publicApiKey.rows[0].id;

    const res = await call(app, "DELETE", `/api/developer/keys/${aKeyId}`, { token: tokenFor(b.user) });

    expect(res.status).toBe(404);
    expect(db.tables.publicApiKey.rows[0].revokedAt).toBeNull();
  });

  it("lets nobody signed in as the customer create or revoke a key (CAL-267)", async () => {
    const { user } = await seedUser({ role: "ADMIN" });
    const operator = tokenFor(user, { claims: { impersonatedBy: "op-1" } });
    await call(app, "POST", "/api/developer/keys", { token: tokenFor(user), body: { name: "K" } });

    const made = await call(app, "POST", "/api/developer/keys", { token: operator, body: { name: "X" } });
    const revoked = await call(app, "DELETE", `/api/developer/keys/${db.tables.publicApiKey.rows[0].id}`, { token: operator });

    expect([made.status, revoked.status]).toEqual([403, 403]);
    expect(db.tables.publicApiKey.rows).toHaveLength(1);
    expect(db.tables.publicApiKey.rows[0].revokedAt).toBeNull();
  });

  it.each(["write", "webhook"])("refuses the scope %s, which does nothing", async (scope) => {
    const { user } = await seedUser({ role: "ADMIN" });
    const res = await call(app, "POST", "/api/developer/keys", { token: tokenFor(user), body: { name: "K", scopes: ["read", scope] } });

    expect(res.status).toBe(400);
    expect(db.tables.publicApiKey.rows).toHaveLength(0);
  });

  it("forbids a MEMBER from revoking a key in their own tenant", async () => {
    const admin = await seedUser({ role: "ADMIN" });
    const member = await seedUser({ role: "MEMBER", orgId: admin.org.id });
    await call(app, "POST", "/api/developer/keys", { token: tokenFor(admin.user), body: { name: "K" } });
    const keyId = db.tables.publicApiKey.rows[0].id;

    const res = await call(app, "DELETE", `/api/developer/keys/${keyId}`, { token: tokenFor(member.user) });

    expect(res.status).toBe(403);
    expect(db.tables.publicApiKey.rows[0].revokedAt).toBeNull();
  });
});

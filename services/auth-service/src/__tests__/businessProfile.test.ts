/** CAL-135: the caller's name, company and prompt can be changed only by an admin of an account that isn't blocked. */
import { describe, it, expect } from "vitest";
import { buildApp, call } from "./helpers/http";
import { seedUser, tokenFor } from "./helpers/fixtures";
import { db } from "./helpers/fakeDb";

const app = buildApp();
const body = { aiCallerName: "Sam", aiCallerCompany: "Acme", aiSystemPrompt: "q".repeat(60) };

async function save(role: string, status: string) {
  const { org, user } = await seedUser();
  const row = db.tables.organization.rows.find((o) => o.id === org.id)!;
  row.status = status;
  const member = db.tables.user.rows.find((u) => u.id === user.id)!;
  member.role = role;
  const token = tokenFor({ ...user, role } as typeof user, { tokenVersion: user.tokenVersion });
  const res = await call(app, "PATCH", "/api/me/business-profile", { token, body });
  return { status: res.status, saved: row.aiCallerName === "Sam" };
}

describe("PATCH /api/me/business-profile", () => {
  it.each(["TRIAL", "ACTIVE"])("an admin of a %s account saves it", async (status) => {
    expect(await save("ADMIN", status)).toEqual({ status: 200, saved: true });
  });

  it.each(["MEMBER", "VIEWER"])("a %s can't", async (role) => {
    expect(await save(role, "ACTIVE")).toEqual({ status: 403, saved: false });
  });

  it.each(["PAST_DUE", "SUSPENDED", "CANCELED"])("nobody can while the account is %s", async (status) => {
    expect(await save("ADMIN", status)).toEqual({ status: 402, saved: false });
  });
});

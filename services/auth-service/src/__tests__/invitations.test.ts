/**
 * CAL-259: who may invite, the limits per mailbox, and what the admin hears about the
 * email. Links, places and other customers: tests/integration/auth-isolation.check.mjs.
 */
import crypto from "node:crypto";
import bcrypt from "bcryptjs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { buildApp, call } from "./helpers/http";
import { seedUser, tokenFor } from "./helpers/fixtures";
import { db } from "./helpers/fakeDb";
import { sentEmails } from "./helpers/setup";

const app = buildApp();
const PATH = "/api/auth/invitations";
let admin: Awaited<ReturnType<typeof seedUser>>;

async function newAdmin(opts: Parameters<typeof seedUser>[0] = {}) {
  const seeded = await seedUser(opts);
  await db.prisma.subscription.create({ data: { organizationId: seeded.org.id, plan: { seatLimit: 10 } } });
  return seeded;
}
beforeEach(async () => {
  admin = await newAdmin();
});
const invite = (email: string, by = admin, claims = {}, role = "MEMBER") =>
  call(app, "POST", PATH, { token: tokenFor(by.user, { claims }), body: { email, role } });
const invitations = () => db.tables.teamInvitation.rows;

describe("who may invite", () => {
  it.each(["MEMBER", "VIEWER"] as const)("a %s can't invite or see invitations", async (role) => {
    const other = await seedUser({ role, orgId: admin.org.id });
    expect((await invite("new@example.test", other)).status).toBe(403);
    expect((await call(app, "GET", PATH, { token: tokenFor(other.user) })).status).toBe(403);
    expect(invitations()).toEqual([]);
  });

  it("an operator signed in as the customer can't invite, send again or withdraw", async () => {
    expect((await invite("open@example.test")).status).toBe(201);
    const [{ id }] = invitations();
    const before = structuredClone(invitations());
    const token = tokenFor(admin.user, { claims: { impersonatedBy: "operator" } });
    for (const [method, path] of [["POST", PATH], ["POST", `${PATH}/${id}/resend`], ["DELETE", `${PATH}/${id}`]]) {
      const res = await call(app, method, path, { token, body: { email: "new@example.test", role: "MEMBER" } });
      expect([res.status, res.body.error]).toEqual([403, "IMPERSONATION_NOT_ALLOWED"]);
    }
    expect(invitations()).toEqual(before);
    expect(sentEmails).toHaveLength(1);
  });

  it("an admin whose own address isn't confirmed can't invite", async () => {
    const fresh = await newAdmin({ emailVerified: false });
    const res = await invite("new@example.test", fresh);
    expect([res.status, res.body.error]).toEqual([403, "EMAIL_NOT_VERIFIED"]);
    expect(sentEmails).toEqual([]);
  });

  it.each(["VIEWER", "OWNER", "", null])("the role %j is refused", async (role) => {
    expect((await invite("new@example.test", admin, {}, role as string)).status).toBe(400);
  });
});

describe("limits", () => {
  it("one mailbox gets three invitations a day from everyone together, however it is written", async () => {
    const others = [await newAdmin(), await newAdmin(), await newAdmin()];
    const written = ["Jo@Example.test", "jo+1@example.test", "JO+2@example.test"];
    for (const [n, email] of written.entries()) expect((await invite(email, others[n])).status).toBe(201);
    const res = await invite("jo@example.test");
    expect([res.status, res.body.error]).toEqual([429, "MAILBOX_LIMIT"]);
    expect(sentEmails).toHaveLength(3);
    expect(invitations().filter((i) => i.organizationId === admin.org.id)).toEqual([]);
    expect((await invite("someone-else@example.test")).status).toBe(201);
  });

  it("invitations don't use up someone's password emails, nor the other way round", async () => {
    const owner = await seedUser({ email: "owner@example.test" });
    const others = [await newAdmin(), await newAdmin(), await newAdmin()];
    for (const by of others) expect((await invite(owner.user.email, by)).status).toBe(201);
    const reset = () => call(app, "POST", "/api/auth/forgot-password", { body: { email: owner.user.email } });
    for (let n = 0; n < 5; n++) await reset();
    expect(sentEmails.filter((e) => e.template === "passwordReset")).toHaveLength(5);
  });
});

describe("joining", () => {
  const accept = (body: Record<string, unknown>) => call(app, "POST", `${PATH}/accept`, { body: { name: "New Person", password: "Invited-Person-7", ...body } });

  it.each([
    ["WEAK_PASSWORD", { password: "alllowercase" }],
    ["INVALID_INPUT", { password: 12345678 }],
    ["INVALID_INPUT", { name: "Win at www.example.test" }],
    ["INVALID_INPUT", { name: "" }],
  ])("%s: %j", async (error, body) => {
    const res = await accept({ token: "a".repeat(64), ...body });
    expect([res.status, res.body.error]).toEqual([400, error]);
  });

  it("hashes no password for a link that doesn't work", async () => {
    const hash = vi.spyOn(bcrypt, "hash");
    const token = crypto.randomBytes(32).toString("hex");
    expect((await accept({ token })).body.error).toBe("INVALID_INVITATION");
    expect(hash).not.toHaveBeenCalled();
    hash.mockRestore();
  });
});

describe("what the admin hears about the email", () => {
  const answer = (respond: () => Promise<Response>) => vi.stubGlobal("fetch", vi.fn(respond));
  const failed = (code: string) => Object.assign(new TypeError("fetch failed"), { cause: { code } });

  it.each([
    ["sent", async () => new Response("{}", { status: 200 })],
    ["not_sent", async () => new Response("{}", { status: 429 })],
    ["not_sent", async () => new Response("{}", { status: 503 })],
    ["maybe_sent", async () => new Response("{}", { status: 502 })],
    ["not_sent", async () => Promise.reject(failed("ECONNREFUSED"))],
    ["maybe_sent", async () => Promise.reject(new DOMException("late", "TimeoutError"))],
  ])("%s", async (expected, respond) => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    answer(respond);
    const res = await invite("new@example.test");
    expect([res.status, res.body.email]).toEqual([201, expected]);
    expect(invitations()).toHaveLength(1);
    expect(JSON.stringify(logged.mock.calls)).not.toContain("new@example.test");
    logged.mockRestore();
  });

  it("counts for the organisation, and is refused rather than skipped", async () => {
    await invite("new@example.test");
    expect(sentEmails[0]).toMatchObject({ template: "teamInvitation", organizationId: admin.org.id, required: true });
    expect(Object.keys(sentEmails[0].data).sort()).toEqual(["acceptUrl", "inviterEmail"]);
  });
});

/** CAL-160 — an address is the same account however it is typed. */
import { describe, expect, it } from "vitest";
import { buildApp, call } from "./helpers/http";
import { seedUser, STRONG_PASSWORD } from "./helpers/fixtures";
import { db } from "./helpers/fakeDb";
import { sentEmails } from "./helpers/setup";

const app = buildApp();
const post = (path: string, body: unknown) => call(app, "POST", `/api/auth/${path}`, { body } as never);
const signUp = async (email: string) => {
  await db.prisma.plan.create({ data: { tier: "FREE", seatLimit: 1 } });
  return post("register", { email, password: STRONG_PASSWORD, name: "Bo", orgName: "Bo Ltd" });
};
const SPELLINGS = ["bo@shop.test", "Bo@Shop.test", "BO@SHOP.TEST", " bo@shop.test "];

describe("a new account", () => {
  it("is stored in lower case, once", async () => {
    expect((await signUp("Bo@Shop.test")).status).toBe(201);
    expect(db.tables.user.rows.map((u) => u.email)).toEqual(["bo@shop.test"]);
    expect(sentEmails[0].to).toBe("bo@shop.test");
    for (const email of SPELLINGS.slice(0, 3)) {
      expect(await signUp(email)).toMatchObject({ status: 400, body: { error: "User exists" } });
    }
  });

  it.each(SPELLINGS)("gets its verification email again as %j", async (email) => {
    await seedUser({ email: "bo@shop.test", emailVerified: false });
    await post("resend-verification", { email });
    expect(sentEmails.map((m) => m.to)).toEqual(["bo@shop.test"]);
  });

  it.each(SPELLINGS)("logs in and resets as %j", async (email) => {
    await seedUser({ email: "bo@shop.test" });
    expect((await post("login", { email, password: STRONG_PASSWORD })).status).toBe(200);
    expect((await post("login", { email, password: "Wrong-Horse-9" })).status).toBe(401);
    await post("forgot-password", { email: email.trim() });
    expect(sentEmails.map((m) => m.to)).toEqual(["bo@shop.test"]);
  });
});

describe("an account stored with capitals, from before", () => {
  it("still logs in as it is stored, and can't be signed up again that way", async () => {
    await seedUser({ email: "Bo@Shop.test" });
    expect((await post("login", { email: "Bo@Shop.test", password: STRONG_PASSWORD })).status).toBe(200);
    expect((await signUp("Bo@Shop.test")).status).toBe(400);
  });
});

it.each(["bo@shop.test", "nobody@shop.test"])("login without a password answers the same for %s", async (email) => {
  await seedUser({ email: "bo@shop.test" });
  expect(await post("login", { email })).toMatchObject({ status: 401, body: { error: "Invalid credentials" } });
});

it.each([undefined, null, "", 5, { contains: "@" }])("login with %j as the address is refused", async (email) => {
  await seedUser({ email: "bo@shop.test" });
  expect((await post("login", { email, password: STRONG_PASSWORD })).status).toBe(401);
});

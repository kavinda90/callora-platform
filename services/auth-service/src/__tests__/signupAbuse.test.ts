/** CAL-145 — nobody can use sign-up to have us mail their text to a stranger. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildApp, call } from "./helpers/http";
import { seedUser, tokenFor, STRONG_PASSWORD } from "./helpers/fixtures";
import { db } from "./helpers/fakeDb";
import { sentEmails } from "./helpers/setup";

const app = buildApp();
const VICTIM = "victim@elsewhere.test";
const post = (path: string, body: unknown, token?: string) => call(app, "POST", `/api/auth/${path}`, { body, token } as never);

async function signUp(over: Record<string, unknown> = {}) {
  await db.prisma.plan.create({ data: { tier: "FREE", seatLimit: 1 } });
  return post("register", { email: VICTIM, password: STRONG_PASSWORD, name: "CANARY-NAME", orgName: "CANARY-ORG", ...over });
}
const tokenOf = (i = -1) =>
  new URL(sentEmails.filter((e) => e.template === "verifyEmail").at(i)!.data.verifyUrl).searchParams.get("token")!;
const templates = () => sentEmails.map((e) => e.template);
const settled = () => new Promise((r) => setTimeout(r, 20));

afterEach(() => void vi.useRealTimers());

describe("before the address is verified", () => {
  it("sign-up sends one email, with none of the typed text", async () => {
    expect((await signUp()).status).toBe(201);
    await settled();
    expect(sentEmails).toEqual([{ template: "verifyEmail", to: VICTIM, data: { verifyUrl: expect.any(String) } }]);
  });

  it("no other email holds it either", async () => {
    await signUp();
    await post("resend-verification", { email: VICTIM });
    await post("forgot-password", { email: VICTIM });
    expect(templates()).toEqual(["verifyEmail", "verifyEmail", "passwordReset"]);
    expect(JSON.stringify(sentEmails)).not.toContain("CANARY");
  });
});

describe("verifying the address", () => {
  it("sends the welcome email once, also after a double click", async () => {
    await signUp();
    const token = tokenOf();
    const answers = await Promise.all([post("verify-email", { token, password: STRONG_PASSWORD }), post("verify-email", { token, password: STRONG_PASSWORD })]);
    await settled();
    expect(answers.some((a) => a.status === 200)).toBe(true);
    expect(sentEmails.filter((e) => e.template === "welcome")).toEqual([
      { template: "welcome", to: VICTIM, data: { name: "CANARY-NAME", orgName: "CANARY-ORG", trialEndDate: expect.any(String) } },
    ]);
  });

  it.each([undefined, "", "Wrong-Horse-9", { $ne: "" }])("the link without the account's password (%j) verifies nothing", async (password) => {
    await signUp();
    const res = await post("verify-email", { token: tokenOf(), password });
    expect(res).toMatchObject({ status: 401, body: { error: "WRONG_PASSWORD" } });
    expect(db.tables.user.rows[0].emailVerified).toBe(false);
    // The link still works afterwards.
    expect((await post("verify-email", { token: tokenOf(), password: STRONG_PASSWORD })).status).toBe(200);
  });

  it("opening the address with GET, as a mail scanner does, verifies nothing", async () => {
    await signUp();
    const res = await call(app, "GET", `/api/auth/verify-email?token=${tokenOf()}`, {} as never);
    expect(res.status).toBe(404);
    expect(db.tables.user.rows[0].emailVerified).toBe(false);
  });

  it("the owner of the address takes over an account a stranger made with it", async () => {
    await signUp();
    await post("forgot-password", { email: VICTIM });
    const reset = new URL(sentEmails.at(-1)!.data.resetUrl).searchParams.get("token");
    expect((await post("reset-password", { token: reset, newPassword: "Owners-Own-Pass-7" })).status).toBe(200);

    // The reset came by email, so it verifies the address, and the old link only says so.
    expect(db.tables.user.rows[0].emailVerified).toBe(true);
    expect((await post("verify-email", { token: tokenOf(), password: "Owners-Own-Pass-7" })).body).toMatchObject({ alreadyVerified: true });
    await settled();
    expect(templates()).toEqual(["verifyEmail", "passwordReset", "welcome"]);
    expect(JSON.stringify(sentEmails)).not.toContain("CANARY");
    expect((await post("login", { email: VICTIM, password: STRONG_PASSWORD })).status).toBe(401);
    expect((await post("login", { email: VICTIM, password: "Owners-Own-Pass-7" })).status).toBe(200);
  });

  it("sends none when another request verified it meanwhile", async () => {
    await signUp();
    const token = tokenOf();
    const { updateMany } = db.prisma.user;
    vi.spyOn(db.prisma.user, "updateMany").mockImplementationOnce(async (args) => {
      db.tables.user.rows[0].emailVerified = true;
      return updateMany.call(db.prisma.user, args);
    });
    expect((await post("verify-email", { token, password: STRONG_PASSWORD })).status).toBe(200);
    await settled();
    expect(templates()).toEqual(["verifyEmail"]);
  });

  it("a verified user's reset email holds the name; a resend sends them nothing", async () => {
    const { user } = await seedUser();
    await post("forgot-password", { email: user.email });
    await post("resend-verification", { email: user.email });
    expect(sentEmails).toEqual([expect.objectContaining({ template: "passwordReset", data: expect.objectContaining({ name: "Test User" }) })]);
  });

  it("sends none for an expired or wrong link", async () => {
    await signUp();
    db.tables.user.rows[0].verifyTokenExp = new Date(0);
    expect((await post("verify-email", { token: tokenOf(), password: STRONG_PASSWORD })).status).toBe(400);
    expect((await post("verify-email", { token: "wrong", password: STRONG_PASSWORD })).status).toBe(400);
    // An expired link is no way to try passwords, and the stored hash is no link.
    expect((await post("verify-email", { token: tokenOf(), password: "Wrong-Horse-9" })).status).toBe(400);
    db.tables.user.rows[0].verifyTokenExp = new Date(Date.now() + 60_000);
    expect((await post("verify-email", { token: db.tables.user.rows[0].verifyToken, password: STRONG_PASSWORD })).status).toBe(400);
    await settled();
    expect(templates()).toEqual(["verifyEmail"]);
  });

  it("succeeds when the welcome email can't be prepared", async () => {
    await signUp();
    vi.spyOn(db.prisma.subscription, "findUnique").mockRejectedValueOnce(new Error("down"));
    expect((await post("verify-email", { token: tokenOf(), password: STRONG_PASSWORD })).status).toBe(200);
    await settled();
    expect(db.tables.user.rows[0].emailVerified).toBe(true);
    expect(templates()).toEqual(["verifyEmail"]);
  });
});

it.each(["forgot-password", "resend-verification"])("%s doesn't wait for the email, which would show that the account exists", async (path) => {
  const { user } = await seedUser({ emailVerified: false });
  let asked = 0;
  vi.stubGlobal("fetch", () => (asked++, new Promise(() => undefined)));
  expect((await post(path, { email: user.email })).status).toBe(200);
  expect(asked).toBe(1);
});

describe("names", () => {
  const BAD = ["x".repeat(81), "   ", "Claim at https://evil.test", "go to WWW.evil.test", "two\nlines", "tab\there", "line\u2028break"];
  it.each(BAD.flatMap((v) => [["name", v], ["orgName", v]]))("%s %j is refused", async (field, value) => {
    const res = await signUp({ [field]: value });
    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/80 characters/);
    expect(db.tables.user.rows).toEqual([]);
    expect(sentEmails).toEqual([]);
  });

  it.each(["J. O'Neil-Smith", "Zoë 李", "Booking.com", "A & B <Studio>", "x".repeat(80)])("%j is fine", async (value) => {
    expect((await signUp({ name: value, orgName: value })).status).toBe(201);
  });
});

describe("five emails an hour to one mailbox", () => {
  it("counts the sign-up email, and every spelling of the address", async () => {
    await signUp();
    const spellings = ["Victim+a@elsewhere.test", "VICTIM+b@Elsewhere.test", "victim+1@elsewhere.test"];
    for (const email of spellings) expect((await signUp({ email })).status).toBe(201);
    await post("forgot-password", { email: spellings[0] });
    expect(sentEmails).toHaveLength(5);

    await post("forgot-password", { email: spellings[1] });
    await post("resend-verification", { email: VICTIM });
    await post("resend-verification", { email: spellings[0] });
    expect(await signUp({ email: "vIctim+2@elsewhere.test" })).toMatchObject({
      status: 429,
      body: { message: expect.stringMatching(/try again in an hour/) },
    });
    expect(sentEmails).toHaveLength(5);
    expect(db.tables.user.rows).toHaveLength(4);
    // Someone else at the same company isn't affected.
    expect((await signUp({ email: "victor@elsewhere.test" })).status).toBe(201);
  });

  it("one address gets five of each kind, and the same answers after that", async () => {
    const { user } = await seedUser({ emailVerified: false });
    const other = await seedUser({ emailVerified: false });
    const answers = [];
    for (let i = 0; i < 14; i++) answers.push(await post(i % 2 ? "forgot-password" : "resend-verification", { email: user.email }));
    expect(new Set(answers.map((a) => a.status))).toEqual(new Set([200]));
    expect(answers[12].body).toEqual(answers[0].body);
    expect(answers[13].body).toEqual(answers[1].body);
    expect(templates().sort()).toEqual([...Array(5).fill("passwordReset"), ...Array(5).fill("verifyEmail")]);
    // The last link that was sent still works: a refused request changes nothing.
    expect((await post("verify-email", { token: tokenOf(), password: STRONG_PASSWORD })).status).toBe(200);

    await post("resend-verification", { email: other.user.email });
    expect(sentEmails.filter((e) => e.to === other.user.email && e.template === "verifyEmail")).toHaveLength(1);
  });

  it("a stranger's sign-ups can't stop a verified customer's password reset", async () => {
    const { user } = await seedUser({ email: "owner@customer.test" });
    await signUp({ email: "owner+z@customer.test" });
    for (let i = 0; i < 5; i++) await post("resend-verification", { email: "owner+z@customer.test" });
    expect(sentEmails).toHaveLength(5);

    for (let i = 0; i < 6; i++) await post("forgot-password", { email: user.email });
    expect(sentEmails.filter((m) => m.template === "passwordReset").map((m) => m.to)).toEqual(Array(5).fill(user.email));
  });

  it("a stranger who signed up with the address can't stop its owner's reset", async () => {
    await signUp();
    for (let i = 0; i < 6; i++) await post("resend-verification", { email: VICTIM });
    expect(templates()).toEqual(Array(5).fill("verifyEmail"));
    await post("forgot-password", { email: VICTIM });
    expect(sentEmails.at(-1)).toMatchObject({ template: "passwordReset", to: VICTIM });
  });

  it("starts again after an hour", async () => {
    const { user } = await seedUser();
    const send = () => post("forgot-password", { email: user.email });
    for (let i = 0; i < 6; i++) await send();
    expect(sentEmails).toHaveLength(5);
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 61 * 60_000 });
    await send();
    expect(sentEmails).toHaveLength(6);
  });

  it("tells a signed-in user", async () => {
    const { user } = await seedUser({ emailVerified: false });
    const token = tokenFor(user as never);
    for (let i = 0; i < 5; i++) expect((await post("resend-verify", {}, token)).status).toBe(200);
    expect(await post("resend-verify", {}, token)).toMatchObject({ status: 429, body: { message: expect.stringMatching(/try again in an hour/) } });
    expect(sentEmails).toHaveLength(5);
  });
});

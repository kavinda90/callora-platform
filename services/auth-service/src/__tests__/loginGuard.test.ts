/** CAL-154 — wrong passwords are limited per account, without locking its owner out. */
import { afterEach, describe, expect, it, vi } from "vitest";
import bcrypt from "bcryptjs";
import { LoginGuard } from "@callora/shared";
import { buildApp, call } from "./helpers/http";
import { seedUser } from "./helpers/fixtures";
import { sentEmails } from "./helpers/setup";

const app = buildApp();
app.set("trust proxy", 1);
const login = (email: string, password: string, ip: string) =>
  call(app, "POST", "/api/auth/login", { body: { email, password }, headers: { "x-forwarded-for": ip } });
const resetToken = () =>
  new URL(sentEmails.filter((e) => e.template === "passwordReset").at(-1)!.data.resetUrl as string).searchParams.get("token");
const flood = async (email: string, n = 20) =>
  (await Promise.all(Array.from({ length: n }, (_, i) => login(email, "Wrong-Password-1", `198.51.100.${i}`)))).map((r) => r.status);

afterEach(() => vi.useRealTimers());

describe("login", () => {
  it("20 wrong passwords an hour per account, from any addresses, also at the same moment", async () => {
    const { user, password } = await seedUser();
    const statuses = await flood(user.email, 30);
    expect(statuses.filter((s) => s === 401)).toHaveLength(20);
    expect(statuses.filter((s) => s === 429)).toHaveLength(10);
    // Not even the right one, or the limit would tell a guesser when to stop.
    expect((await login(user.email.toUpperCase(), password, "192.0.2.9")).status).toBe(429);
  });

  it("answers the same for an address without an account", async () => {
    const { user } = await seedUser();
    expect((await flood(user.email, 22)).sort()).toEqual((await flood("nobody@acme.test", 22)).sort());
  });

  it("compares a password for an address without an account too, so the time doesn't tell", async () => {
    const { user } = await seedUser();
    const compare = vi.spyOn(bcrypt, "compare");
    for (const email of [user.email, "nobody@acme.test"]) {
      compare.mockClear();
      expect((await login(email, "Wrong-Password-1", "192.0.2.9")).status).toBe(401);
      expect(compare).toHaveBeenCalledTimes(1);
    }
    // As slow as the hash of a real sign-up; the test users have a quicker one.
    expect(bcrypt.getRounds(compare.mock.calls[0][1])).toBe(10);
    compare.mockRestore();
  });

  it("an address that signed in before still gets in, with a limit of its own", async () => {
    const { user, password } = await seedUser();
    expect((await login(user.email, password, "203.0.113.1")).status).toBe(200);
    await flood(user.email);
    expect((await login(user.email, password, "203.0.113.1")).status).toBe(200);
    for (let i = 0; i < 20; i++) expect((await login(user.email, "Wrong-Password-1", "203.0.113.1")).status).toBe(401);
    expect((await login(user.email, password, "203.0.113.1")).status).toBe(429);
  });

  it("a password reset lets the owner in from a new address, and nobody else", async () => {
    const { user } = await seedUser();
    await flood(user.email);
    await call(app, "POST", "/api/auth/forgot-password", { body: { email: user.email } });
    const token = resetToken();
    const reset = await call(app, "POST", "/api/auth/reset-password", {
      body: { token, newPassword: "New-Password-9" },
      headers: { "x-forwarded-for": "203.0.113.7" },
    });
    expect(reset.status).toBe(200);
    expect((await login(user.email, "New-Password-9", "203.0.113.7")).status).toBe(200);
    expect((await login(user.email, "New-Password-9", "192.0.2.9")).status).toBe(429);
  });

  it("a reset gives a known address its tries back, and forgets the others", async () => {
    const { user, password } = await seedUser();
    for (const ip of ["203.0.113.1", "203.0.113.2"]) expect((await login(user.email, password, ip)).status).toBe(200);
    await flood(user.email);
    for (let i = 0; i < 21; i++) await login(user.email, "Wrong-Password-1", "203.0.113.1");
    await call(app, "POST", "/api/auth/forgot-password", { body: { email: user.email } });
    const token = resetToken();
    await call(app, "POST", "/api/auth/reset-password", { body: { token, newPassword: "New-Password-9" }, headers: { "x-forwarded-for": "203.0.113.1" } });
    expect((await login(user.email, "New-Password-9", "203.0.113.1")).status).toBe(200);
    expect((await login(user.email, "New-Password-9", "203.0.113.2")).status).toBe(429);
  });

  it("right passwords don't use up the allowance", async () => {
    const { user, password } = await seedUser();
    for (let i = 0; i < 25; i++) expect((await login(user.email, password, `203.0.113.${i}`)).status).toBe(200);
  });
});

describe("LoginGuard", () => {
  const useUp = (g: LoginGuard, ip?: string) => {
    for (let i = 0; i < 20; i++) expect(g.take("a@x.test", ip)).toBe(true);
    expect(g.take("a@x.test", ip)).toBe(false);
  };

  it("starts again after an hour, and forgets an address after 30 days", () => {
    vi.useFakeTimers();
    const g = new LoginGuard();
    g.succeeded("a@x.test", "203.0.113.1");
    useUp(g);
    vi.advanceTimersByTime(60 * 60 * 1000);
    useUp(g);
    expect(g.take("a@x.test", "203.0.113.1")).toBe(true);
    vi.advanceTimersByTime(30 * 24 * 60 * 60 * 1000);
    useUp(g);
    expect(g.take("a@x.test", "203.0.113.1")).toBe(false);
  });

  it.each([
    ["2001:db8:1:2::1", "2001:db8:1:2:aaaa:bbbb:cccc:dddd", true],
    ["2001:db8:1:2::1", "2001:db8:1:3::1", false],
    ["2001:db8::1", "2001:0db8:0:0:5::9", true],
    ["::ffff:203.0.113.1", "203.0.113.1", true],
    ["203.0.113.1", "203.0.113.2", false],
  ])("known %s, then %s: %s", (known, ip, same) => {
    const g = new LoginGuard();
    g.succeeded("a@x.test", known);
    useUp(g);
    expect(g.take("a@x.test", ip)).toBe(same);
  });

  it("keeps no name as it was typed, however long", () => {
    const g = new LoginGuard();
    const long = "x".repeat(10_000);
    g.take(long, "203.0.113.1");
    g.succeeded(long, "203.0.113.1");
    const { counts, known } = g as unknown as Record<"counts" | "known", Map<string, unknown>>;
    for (const key of [...counts.keys(), ...known.keys()]) expect(key.length).toBeLessThan(100);
  });

  it("invented names can't push out an account that reached its limit", () => {
    const g = new LoginGuard();
    useUp(g);
    for (let i = 0; i < 60_000; i++) g.take(`x${i}@x.test`, undefined);
    expect(g.take("a@x.test", undefined)).toBe(false);
  });
});

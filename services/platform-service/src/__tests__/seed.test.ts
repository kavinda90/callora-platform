/** CAL-252: the commands that make the plans and the first admin on a new database. */
import { beforeEach, expect, it, vi } from "vitest";
import bcrypt from "bcryptjs";
import { openToken, prisma, sealToken } from "@callora/shared";
import { seedAdmin } from "../seed/admin.js";
import { encryptTokens } from "../seed/encryptTokens.js";
import { seedPlans } from "../seed/plans.js";

vi.mock("@callora/shared", async () => ({
  ...(await vi.importActual<object>("@callora/shared")),
  prisma: (await vi.importActual<{ fakeOrgDb(): unknown }>("../../../../tests/_helpers/fake-org-db")).fakeOrgDb(),
}));

type Row = Record<string, unknown>;
const db = prisma as unknown as {
  reset(): void;
  seed(model: string, ...rows: Row[]): void;
  rows(model: string): Row[];
  failOnce(model: string, op: string): void;
};
const PRICES = ["--starter", "price_s", "--pro", "price_p"];
beforeEach(() => db.reset());

it("creates the plans once and leaves changed ones alone", async () => {
  db.seed("plan", { id: "p", tier: "STARTER", name: "Mine", priceCents: 1, stripePriceId: "price_mine" });
  await seedPlans(PRICES);
  expect(await seedPlans([])).toEqual(["Free", "Starter", "Pro"].map((n) => `${n}: already there, not changed`));
  expect(db.rows("plan").map((p) => [p.tier, p.stripePriceId])).toEqual([
    ["STARTER", "price_mine"],
    ["FREE", "no-price-free"],
    ["PRO", "price_p"],
  ]);
  expect(db.rows("auditLog").map((a) => a.target)).toEqual(["FREE", "PRO"]);
  // 750 searches, 50 million AI tokens, 25,000 emails (D-033). Mine keeps what it had: none.
  expect(db.rows("plan")[2]).toMatchObject({ maxPlacesPerMonth: 15_000, maxGeminiTokensPerMonth: 50_000_000, maxEmailsPerMonth: 25_000 });
  expect(db.rows("plan")[0].maxPlacesPerMonth).toBeUndefined();
});

it.each([[[]], [["--starter", "price_s"]], [["--starter", "prod_s", "--pro", "price_p"]]])(
  "creates nothing without the right Stripe prices: %j",
  async (args) => {
    await expect(seedPlans(args)).rejects.toThrow("Give the Stripe price");
    expect(db.rows("plan")).toEqual([]);
  }
);

it("makes an admin whose password is only in the answer", async () => {
  const password = await seedAdmin(["Me@Example.com"]);
  const [admin] = db.rows("platformUser");
  expect(admin).toMatchObject({ email: "me@example.com", isSuperAdmin: true });
  expect(password.length).toBeGreaterThanOrEqual(24);
  expect(await bcrypt.compare(password, admin.passwordHash as string)).toBe(true);
  expect(JSON.stringify([db.rows("platformUser"), db.rows("auditLog")])).not.toContain(password);
  expect(db.rows("auditLog")).toMatchObject([{ action: "platform_admin_created", target: admin.id }]);
});

it("changes a password only when asked to", async () => {
  await expect(seedAdmin(["me@example.com", "--reset-password"])).rejects.toThrow("no admin");
  const first = await seedAdmin(["me@example.com"]);
  const hash = () => db.rows("platformUser")[0].passwordHash as string;
  await expect(seedAdmin(["me@example.com"])).rejects.toThrow("exists");
  expect(await bcrypt.compare(first, hash())).toBe(true);
  const second = await seedAdmin(["me@example.com", "--reset-password"]);
  expect(await bcrypt.compare(second, hash())).toBe(true);
  expect(db.rows("platformUser")).toHaveLength(1);
  // Several slow password hashes: over 5 seconds on a busy computer.
}, 20_000);

it("changes nothing if the audit row can't be saved", async () => {
  db.failOnce("auditLog", "create");
  await expect(seedAdmin(["me@example.com"])).rejects.toThrow();
  db.failOnce("auditLog", "create");
  await expect(seedPlans(PRICES)).rejects.toThrow();
  expect([db.rows("platformUser"), db.rows("plan")]).toEqual([[], []]);
});

it("encrypts the keys of connected accounts once (CAL-083)", async () => {
  vi.stubEnv("SECRETS_ENCRYPTION_KEY", "ab".repeat(32));
  const done = sealToken("DONE");
  vi.stubEnv("SECRETS_ENCRYPTION_KEY", "");
  await expect(encryptTokens()).rejects.toThrow("SECRETS_ENCRYPTION_KEY is missing");
  vi.stubEnv("SECRETS_ENCRYPTION_KEY", "ab".repeat(32));
  db.seed("calendarConnection", { id: "1", accessToken: "A", refreshToken: null }, { id: "2", accessToken: done, refreshToken: "B" });
  db.seed("ghlConnection", { id: "3", accessToken: "C", refreshToken: "D" }, { id: "4", accessToken: done, refreshToken: done });
  expect(await encryptTokens()).toBe("3 connections encrypted.");
  const stored = [...db.rows("calendarConnection"), ...db.rows("ghlConnection")].map((r) => [r.accessToken, r.refreshToken] as (string | null)[]);
  expect(stored.flat().every((v) => v === null || v.startsWith("enc:v1:"))).toBe(true);
  expect(stored.map((r) => r.map((v) => v && openToken(v)))).toEqual([["A", null], ["DONE", "B"], ["C", "D"], ["DONE", "DONE"]]);
  expect(await encryptTokens()).toBe("0 connections encrypted.");
  expect(db.rows("auditLog")).toMatchObject([{ action: "connection_keys_encrypted", target: "3 connections" }]);
  vi.unstubAllEnvs();
});

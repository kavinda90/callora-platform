// CAL-019, CAL-058: no start without the signing secrets, nor in production with a weak one.
import { readdirSync, readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { requireSigningSecrets, signingSecretProblems, warnWeakPepper, weakSecret } from "../shared/src/signingSecrets";

const good = () => randomBytes(48).toString("hex");
const problems = (env: Record<string, string>, optional: string[] = ["C"]) => signingSecretProblems(["A", "B"], optional, env as never);
const production = { NODE_ENV: "production" };

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

describe("weakSecret", () => {
  it("accepts what openssl makes", () => {
    for (let i = 0; i < 2000; i++) {
      for (const [bytes, form] of [[48, "hex"], [32, "hex"], [32, "base64"]] as const) {
        expect(weakSecret(randomBytes(bytes).toString(form))).toBeNull();
      }
    }
  });

  it.each([
    ["short", "a1b2c3d4e5f6a7b8c9d0a1b2c3d4e5f"],
    ["short once trimmed", `  ${"a1b2c3d4".repeat(3)}          `],
    ["a placeholder", "CHANGE_ME_openssl_rand_hex_48_characters_long"],
    ["a placeholder", "replace-with-a-long-random-string-of-48-bytes"],
    ["a placeholder", "<openssl rand -hex 48, 96 characters in total>"],
    ["a placeholder", "your-nextauth-secret-goes-in-this-place-0000"],
    ["a sample from this repository", "test-nextauth-secret-0123456789abcdef"],
    ["repetitive", "ab".repeat(24)],
  ])("refuses one that is %s", (_why, value) => expect(weakSecret(value)).not.toBeNull());
});

describe("signingSecretProblems", () => {
  it("a missing one is refused everywhere, an optional one may be missing", () => {
    for (const env of [{}, production]) expect(problems(env)).toEqual(["A is not set", "B is not set"]);
    expect(problems({ ...production, A: good(), B: good() })).toEqual([]);
  });

  it("a weak one is refused only in production, the optional one too", () => {
    const weak = { A: "short", B: good(), C: "x" };
    expect(problems(weak)).toEqual([]);
    expect(problems({ ...weak, ...production })).toEqual([
      "A is shorter than 32 characters",
      "C is shorter than 32 characters",
    ]);
  });

  it("two required ones must differ", () => {
    const A = good();
    expect(problems({ ...production, A, B: ` ${A}` })).toEqual(["B is the same as A"]);
    // Empty, the optional one falls back to A anyway.
    expect(problems({ ...production, A, B: good(), C: A })).toEqual([]);
  });
});

it("requireSigningSecrets ends the process and never logs the value", () => {
  const exit = vi.spyOn(process, "exit").mockReturnValue(undefined as never);
  const log = vi.spyOn(console, "error").mockReturnValue();
  vi.stubEnv("NODE_ENV", "production");
  vi.stubEnv("A_SECRET", "hunter2-hunter2");
  requireSigningSecrets(["A_SECRET"]);
  expect(exit).toHaveBeenCalledWith(1);
  expect(JSON.stringify(log.mock.calls)).toContain("A_SECRET is shorter");
  expect(JSON.stringify(log.mock.calls)).not.toContain("hunter2");
  exit.mockClear();
  vi.stubEnv("A_SECRET", good());
  requireSigningSecrets(["A_SECRET"]);
  expect(exit).not.toHaveBeenCalled();
});

it("one that only production needs may be missing in development, and is checked like the others", () => {
  const exit = vi.spyOn(process, "exit").mockReturnValue(undefined as never);
  const log = vi.spyOn(console, "error").mockReturnValue();
  vi.stubEnv("A_SECRET", good());
  for (const [env, token, message] of [
    ["development", "", null], ["production", good(), null],
    ["production", "", "T_TOKEN is not set"], ["production", "short", "T_TOKEN is shorter"],
  ] as const) {
    exit.mockClear();
    log.mockClear();
    vi.stubEnv("NODE_ENV", env);
    vi.stubEnv("T_TOKEN", token);
    requireSigningSecrets(["A_SECRET"], [], ["T_TOKEN"]);
    expect([env, token.length, exit.mock.calls.length]).toEqual([env, token.length, message ? 1 : 0]);
    if (message) expect(log.mock.calls[0][0]).toContain(message);
  }
});

it("a weak pepper is reported in production, and never stops the app", () => {
  const exit = vi.spyOn(process, "exit").mockReturnValue(undefined as never);
  const log = vi.spyOn(console, "error").mockReturnValue();
  for (const env of [{}, production, { DNC_HASH_PEPPER: "pepper-1" }, { ...production, DNC_HASH_PEPPER: good() }]) warnWeakPepper(env as never);
  expect(log).not.toHaveBeenCalled();
  warnWeakPepper({ ...production, DNC_HASH_PEPPER: "pepper-1" } as never);
  expect(log).toHaveBeenCalledTimes(1);
  expect(log.mock.calls[0][0]).toContain("DNC_HASH_PEPPER is shorter");
  expect(log.mock.calls[0][0]).not.toContain("pepper-1");
  expect(exit).not.toHaveBeenCalled();
});

it("every bundle and service checks its secrets before it listens", () => {
  const root = resolve(__dirname, "..");
  const files = ["bundles", "services"].flatMap((dir) => readdirSync(resolve(root, dir)).map((name) => `${dir}/${name}/src/index.ts`));
  expect(files).toHaveLength(13);
  // The development gateway passes requests on; the services behind it check.
  for (const file of files.filter((f) => !f.includes("api-gateway"))) {
    const source = readFileSync(resolve(root, file), "utf8");
    const at = source.search(/^requireSigningSecrets\(\[/m);
    expect(at, file).toBeGreaterThan(-1);
    expect(source.indexOf(".listen("), file).toBeGreaterThan(at);
    // Nothing that starts a worker may come first, unless it is only a definition.
    const before = source.slice(0, at).replace(/^(?:async )?function [\s\S]*?^\}/gm, "");
    expect(before, file).not.toMatch(/^\s*(?:void |await )?(?:boot|start)(?!Otel)\w*\(/m);
  }
  const secrets = (path: string) => /^requireSigningSecrets\((.*)\);/m.exec(readFileSync(resolve(root, path, "src/index.ts"), "utf8"))?.[1];
  expect(secrets("bundles/edge")).toBe('["NEXTAUTH_SECRET", "PLATFORM_JWT_SECRET"], [], ["INTERNAL_SERVICE_TOKEN"]');
  expect(secrets("bundles/core")).toBe('["NEXTAUTH_SECRET"], [], ["INTERNAL_SERVICE_TOKEN"]');
  expect(secrets("bundles/io")).toBe(
    '["NEXTAUTH_SECRET"], ["COLD_EMAIL_TRACK_SECRET", "VAPI_WEBHOOK_SECRET"], ["INTERNAL_SERVICE_TOKEN"]',
  );
  expect(secrets("services/notification-service")).toBe('["NEXTAUTH_SECRET"], ["COLD_EMAIL_TRACK_SECRET"]');
  for (const bundle of ["edge", "core", "io"]) {
    expect(readFileSync(resolve(root, `bundles/${bundle}/src/index.ts`), "utf8")).toMatch(/^warnWeakPepper\(\);/m);
  }
  expect(secrets("services/platform-service")).toBe('["PLATFORM_JWT_SECRET"]');
});

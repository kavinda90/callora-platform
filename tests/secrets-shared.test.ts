/** CAL-012: how saved vendor keys are encrypted and kept in memory (shared/src/secrets). */
import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { decryptSecret, encryptSecret } from "../shared/src/secrets/crypto";
import { SECRET_TTL_MS, clearCache, clearInflight, getCached, getInflight, setCached, setInflight } from "../shared/src/secrets/cache";

const key = () => randomBytes(32);
const flip = (encoded: string, at: number) => {
  const bytes = Buffer.from(encoded, "base64");
  bytes[at < 0 ? bytes.length + at : at] ^= 1;
  return bytes.toString("base64");
};

afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe("encryption", () => {
  beforeEach(() => vi.stubEnv("SECRETS_ENCRYPTION_KEY", key().toString("base64")));

  it.each(["x", "a made-up key", "ключ 🔑", "a".repeat(10_000)])("gives back what was saved (%#)", (text) => {
    const saved = encryptSecret(text);
    // One letter can be among the random bytes by chance.
    if (text.length > 5) expect(Buffer.from(saved, "base64").includes(Buffer.from(text))).toBe(false);
    expect(decryptSecret(saved)).toBe(text);
  });

  it("never saves the same text the same way twice", () => {
    expect(new Set(Array.from({ length: 20 }, () => encryptSecret("same"))).size).toBe(20);
  });

  it.each([["the start value", 0], ["the check value", 12], ["the text", -1]])("a change in %s is noticed", (_what, at) => {
    const saved = encryptSecret("a made-up key");
    expect(() => decryptSecret(flip(saved, at))).toThrow();
  });

  it("another key can't read it", () => {
    const saved = encryptSecret("a made-up key");
    vi.stubEnv("SECRETS_ENCRYPTION_KEY", key().toString("base64"));
    expect(() => decryptSecret(saved)).toThrow();
  });

  it("the key may be written as base64 or hex", () => {
    const same = key();
    vi.stubEnv("SECRETS_ENCRYPTION_KEY", same.toString("base64"));
    const saved = encryptSecret("a made-up key");
    vi.stubEnv("SECRETS_ENCRYPTION_KEY", same.toString("hex").toUpperCase());
    expect(decryptSecret(saved)).toBe("a made-up key");
  });

  it.each([["", "missing"], [randomBytes(16).toString("base64"), "32 bytes"], [randomBytes(16).toString("hex"), "32 bytes"]])(
    "a missing or short key is refused, without showing it (%#)",
    (value, message) => {
      vi.stubEnv("SECRETS_ENCRYPTION_KEY", value);
      for (const use of [() => encryptSecret("x"), () => decryptSecret("x")]) {
        expect(use).toThrow(message);
        if (value) expect(use).not.toThrow(value);
      }
    },
  );

  it.each(["", "short", randomBytes(28).toString("base64")])("text that is too short to be encrypted is refused (%#)", (text) => {
    expect(() => decryptSecret(text)).toThrow("too short");
  });

  it("text that was never encrypted is refused", () => {
    for (const text of ["a made-up key that was saved as it is, without any encryption", randomBytes(60).toString("base64")]) {
      expect(() => decryptSecret(text)).toThrow();
    }
  });
});

describe("memory", () => {
  beforeEach(() => clearCache());

  it("keeps a key for a minute, so that a changed one is used soon", () => {
    vi.useFakeTimers();
    setCached("K", "old");
    vi.advanceTimersByTime(SECRET_TTL_MS - 1);
    expect(getCached("K")).toBe("old");
    vi.advanceTimersByTime(1);
    expect(getCached("K")).toBeUndefined();
    expect(SECRET_TTL_MS).toBe(60_000);
  });

  it("clearing it forgets values and reads that are running", () => {
    setCached("K", "v");
    setInflight("K", Promise.resolve("v"));
    setInflight("L", Promise.resolve("v"));
    clearInflight("L");
    expect([getInflight("K") === undefined, getInflight("L")]).toEqual([false, undefined]);
    clearCache();
    expect([getCached("K"), getInflight("K")]).toEqual([undefined, undefined]);
  });
});

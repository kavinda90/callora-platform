/**
 * CAL-032 / D-006 — per-send reply tokens (lib/replyToken.ts).
 *
 * The expected MAC is computed here with node:crypto, independent of the
 * production helper, so a change to the construction shows up as a failure.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import crypto from "node:crypto";
import { signTrackingHash } from "../lib/coldEmailRender.js";
import {
  replyAddressFor,
  parseReplyToken,
  isReservedReplyAddress,
  buildReplyTo,
} from "../lib/replyToken.js";

const KEY = "unit-test-track-secret-0123456789";
const DOMAIN = "reply.callora-test.example";
const SEND_A = "cmabcdefghij0123456789abc"; // 25 chars, cuid-like
const SEND_B = "cmzyxwvutsrq9876543210xyz";

const macOf = (sendId: string, key = KEY) =>
  crypto.createHmac("sha256", key).update(`cold-reply:v1:${sendId}`).digest("hex").slice(0, 24);
const tokenAddr = (sendId: string, domain = DOMAIN) => `r-${sendId}-${macOf(sendId)}@${domain}`;

let warn: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  vi.stubEnv("COLD_EMAIL_TRACK_SECRET", KEY);
  vi.stubEnv("COLD_EMAIL_REPLY_DOMAIN", DOMAIN);
  warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(() => {
  vi.unstubAllEnvs();
  warn.mockRestore();
});

describe("replyAddressFor / parseReplyToken", () => {
  it("builds r-<sendId>-<24 hex HMAC> on the reply domain", () => {
    expect(replyAddressFor(SEND_A)).toBe(tokenAddr(SEND_A));
  });

  it("round-trips, case-insensitively, and ignores the domain", () => {
    const addr = replyAddressFor(SEND_A)!;
    expect(parseReplyToken(addr)).toBe(SEND_A);
    expect(parseReplyToken(addr.toUpperCase())).toBe(SEND_A);
    expect(parseReplyToken(`Callora <${addr.toUpperCase()}>`)).toBe(SEND_A);
    expect(parseReplyToken(tokenAddr(SEND_A, "some.other.test"))).toBe(SEND_A);
  });

  it("keeps the local part within 64 characters for a 25-character id", () => {
    expect(replyAddressFor(SEND_A)!.split("@")[0].length).toBeLessThanOrEqual(64);
  });

  it("returns null when the reply domain is unset or blank", () => {
    vi.stubEnv("COLD_EMAIL_REPLY_DOMAIN", "");
    expect(replyAddressFor(SEND_A)).toBeNull();
    vi.stubEnv("COLD_EMAIL_REPLY_DOMAIN", "   ");
    expect(replyAddressFor(SEND_A)).toBeNull();
  });

  it("returns null for a send id outside [a-z0-9]{20,40}", () => {
    for (const id of ["send-1", "short", "UPPERCASEUPPERCASEUPPER1", `${"a".repeat(41)}`, "a".repeat(19), "has_underscore_0123456789"]) {
      expect(replyAddressFor(id)).toBeNull();
    }
  });

  const good = () => tokenAddr(SEND_A);
  const flip = (c: string) => (c === "0" ? "1" : "0");
  const cases: Array<[string, () => string]> = [
    ["a mac flipped by one character", () => {
      const a = good();
      const i = a.indexOf("@") - 1;
      return a.slice(0, i) + flip(a[i]) + a.slice(i + 1);
    }],
    ["a valid mac moved onto another sendId", () => `r-${SEND_B}-${macOf(SEND_A)}@${DOMAIN}`],
    ["the public tracking hash padded to 24 chars", () => `r-${SEND_A}-${signTrackingHash(SEND_A)}00000000@${DOMAIN}`],
    ["the public tracking hash padded with its own prefix", () => `r-${SEND_A}-${signTrackingHash(SEND_A)}${signTrackingHash(SEND_A).slice(0, 8)}@${DOMAIN}`],
    ["an HMAC over the prospect's address", () => `r-${SEND_A}-${crypto.createHmac("sha256", KEY).update("jane@prospect.test").digest("hex").slice(0, 24)}@${DOMAIN}`],
    ["an HMAC over the bare sendId (no domain separation)", () => `r-${SEND_A}-${crypto.createHmac("sha256", KEY).update(SEND_A).digest("hex").slice(0, 24)}@${DOMAIN}`],
    ["a mac signed with another key", () => `r-${SEND_A}-${macOf(SEND_A, "other-key")}@${DOMAIN}`],
    ["a too-short mac", () => `r-${SEND_A}-${macOf(SEND_A).slice(0, 23)}@${DOMAIN}`],
    ["a too-long mac", () => `r-${SEND_A}-${macOf(SEND_A)}0@${DOMAIN}`],
    ["a non-hex mac", () => `r-${SEND_A}-${"z".repeat(24)}@${DOMAIN}`],
    ["a non-token local part", () => `replies@${DOMAIN}`],
    ["a token with trailing text in the local part", () => `r-${SEND_A}-${macOf(SEND_A)}x@${DOMAIN}`],
    ["a token with a plus tag", () => `r-${SEND_A}-${macOf(SEND_A)}+tag@${DOMAIN}`],
    ["an empty string", () => ""],
    ["no @", () => `r-${SEND_A}-${macOf(SEND_A)}`],
    ["only a domain", () => `@${DOMAIN}`],
  ];
  it.each(cases)("returns null for %s", (_label, make) => {
    expect(parseReplyToken(make())).toBeNull();
  });

  it("never throws, on non-string input or when the key is missing", () => {
    expect(parseReplyToken(undefined as unknown as string)).toBeNull();
    expect(parseReplyToken(42 as unknown as string)).toBeNull();
    vi.stubEnv("COLD_EMAIL_TRACK_SECRET", "");
    vi.stubEnv("NEXTAUTH_SECRET", "");
    expect(() => parseReplyToken(good())).not.toThrow();
    expect(parseReplyToken(good())).toBeNull();
  });

  it("does not verify tokens minted under a rotated key", () => {
    const old = replyAddressFor(SEND_A)!;
    vi.stubEnv("COLD_EMAIL_TRACK_SECRET", "rotated-key-0123456789");
    expect(parseReplyToken(old)).toBeNull();
  });
});

describe("isReservedReplyAddress", () => {
  it("is true for a valid token on any domain and for any address on the reply domain", () => {
    expect(isReservedReplyAddress(tokenAddr(SEND_A, "elsewhere.test"))).toBe(true);
    expect(isReservedReplyAddress(`anything@${DOMAIN}`)).toBe(true);
    expect(isReservedReplyAddress(`Anything@${DOMAIN.toUpperCase()}`)).toBe(true);
  });
  it("is false for an ordinary address", () => {
    expect(isReservedReplyAddress("sales@acme.test")).toBe(false);
    expect(isReservedReplyAddress("")).toBe(false);
  });
  it("only matches the reply domain exactly, not a lookalike", () => {
    expect(isReservedReplyAddress(`a@sub.${DOMAIN}`)).toBe(false);
    expect(isReservedReplyAddress(`a@x${DOMAIN}`)).toBe(false);
  });
  it("treats nothing as a reply-domain address when the domain is unset", () => {
    vi.stubEnv("COLD_EMAIL_REPLY_DOMAIN", "");
    expect(isReservedReplyAddress(`a@${DOMAIN}`)).toBe(false);
  });
});

describe("buildReplyTo", () => {
  it("domain unset: returns exactly today's value", () => {
    vi.stubEnv("COLD_EMAIL_REPLY_DOMAIN", "");
    expect(buildReplyTo({ sendId: SEND_A, configured: "x@t.test" })).toBe("x@t.test");
    expect(buildReplyTo({ sendId: SEND_A, configured: null })).toBeUndefined();
  });

  it("domain unset: does not drop or rewrite a configured address that looks like a token", () => {
    vi.stubEnv("COLD_EMAIL_REPLY_DOMAIN", "");
    const looksLike = tokenAddr(SEND_B);
    expect(buildReplyTo({ sendId: SEND_A, configured: looksLike })).toBe(looksLike);
  });

  it("domain unset: fromEmail is ignored", () => {
    vi.stubEnv("COLD_EMAIL_REPLY_DOMAIN", "");
    expect(buildReplyTo({ sendId: SEND_A, configured: null, fromEmail: "sales@acme.test" })).toBeUndefined();
    expect(buildReplyTo({ sendId: SEND_A, configured: "x@t.test", fromEmail: "sales@acme.test" })).toBe("x@t.test");
  });

  it("domain set, nothing configured, no fromEmail: the token address alone, for this send", () => {
    expect(buildReplyTo({ sendId: SEND_A, configured: null })).toBe(tokenAddr(SEND_A));
    expect(buildReplyTo({ sendId: SEND_A, configured: null, fromEmail: null })).toBe(tokenAddr(SEND_A));
  });

  it("domain set, nothing configured: sender fromEmail first, token second (D-006)", () => {
    expect(buildReplyTo({ sendId: SEND_A, configured: null, fromEmail: "sales@acme.test" })).toEqual([
      "sales@acme.test",
      tokenAddr(SEND_A),
    ]);
  });

  it("domain set, configured present: fromEmail is ignored", () => {
    expect(buildReplyTo({ sendId: SEND_A, configured: "x@t.test", fromEmail: "sales@acme.test" })).toEqual([
      "x@t.test",
      tokenAddr(SEND_A),
    ]);
  });

  it("domain set: a reserved fromEmail is dropped, token only, no address logged", () => {
    expect(buildReplyTo({ sendId: SEND_A, configured: null, fromEmail: `box@${DOMAIN}` })).toBe(tokenAddr(SEND_A));
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0].join(" "))).not.toContain("@");
  });

  it("domain set, configured: tenant address first, token second", () => {
    expect(buildReplyTo({ sendId: SEND_A, configured: "x@t.test" })).toEqual(["x@t.test", tokenAddr(SEND_A)]);
  });

  it("the token it returns parses back to the same send id", () => {
    const [, token] = buildReplyTo({ sendId: SEND_A, configured: "x@t.test" }) as string[];
    expect(parseReplyToken(token)).toBe(SEND_A);
  });

  it.each([
    ["another send's token address", () => tokenAddr(SEND_B)],
    ["another send's token on a different domain", () => tokenAddr(SEND_B, "evil.test")],
    ["an upper-cased token address", () => tokenAddr(SEND_B).toUpperCase()],
    ["this send's own token address", () => tokenAddr(SEND_A)],
    ["any address on the reply domain", () => `catchall@${DOMAIN}`],
  ])("drops a configured reply-to that is %s (AC 5)", (_label, make) => {
    const configured = make();
    expect(buildReplyTo({ sendId: SEND_A, configured })).toBe(tokenAddr(SEND_A));
    expect(warn).toHaveBeenCalledTimes(1);
    const logged = String(warn.mock.calls[0].join(" "));
    expect(logged).toContain(SEND_A);
    expect(logged.toLowerCase()).not.toContain(configured.toLowerCase());
    expect(logged).not.toContain(macOf(SEND_B));
    expect(logged).not.toContain("@");
  });

  it("does not log anything when the configured address is fine", () => {
    buildReplyTo({ sendId: SEND_A, configured: "x@t.test" });
    expect(warn).not.toHaveBeenCalled();
  });

  it("an unusable send id with the domain set falls back to the configured value", () => {
    expect(buildReplyTo({ sendId: "send-1", configured: "x@t.test" })).toBe("x@t.test");
    expect(buildReplyTo({ sendId: "send-1", configured: null })).toBeUndefined();
  });
});

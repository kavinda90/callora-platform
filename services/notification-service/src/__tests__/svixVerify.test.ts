/**
 * CAL-027 — Svix signature verification (the scheme Resend uses). Pure: the clock
 * is passed in as `nowSeconds`.
 */
import { describe, it, expect } from "vitest";
import type { IncomingHttpHeaders } from "node:http";
import { decodeSvixSecret, SvixSecretError, verifySvixSignature } from "../lib/svixVerify.js";
import { digest, toSecret } from "./helpers/svix.js";

// Published test vector from the Svix docs ("verifying webhooks manually").
const DOCS = {
  secret: "whsec_plJ3nmyCDGBKInavdOK15jsl",
  id: "msg_loFOjxBNrRLzqYUf",
  ts: 1731705121,
  body: '{"event_type":"ping","data":{"success":true}}',
  signature: "v1,rAvfW3dJ/X/qxhsaXPOyyCGmRKsaKWcsNccKXlIktD0=",
};

const KEY = Buffer.from("unit-test-signing-key-0123456789");
const NOW = 1_800_000_000;
const ID = "msg_unit";
const BODY = '{"type":"email.bounced","data":{"email_id":"e1"}}';
const valid = (ts: number | string = NOW) => digest(KEY, ID, ts, BODY);

function headers(overrides: IncomingHttpHeaders = {}, ts: number | string = NOW): IncomingHttpHeaders {
  return { "svix-id": ID, "svix-timestamp": String(ts), "svix-signature": `v1,${valid(ts)}`, ...overrides };
}

const verify = (h: IncomingHttpHeaders, body: string | Buffer = BODY, key = KEY) =>
  verifySvixSignature({ rawBody: Buffer.from(body), headers: h, key, nowSeconds: NOW });

const failure = (reason: string) => ({ ok: false, reason });

describe("verifySvixSignature", () => {
  it("verifies the Svix docs test vector", () => {
    const result = verifySvixSignature({
      rawBody: Buffer.from(DOCS.body),
      headers: { "svix-id": DOCS.id, "svix-timestamp": String(DOCS.ts), "svix-signature": DOCS.signature },
      key: decodeSvixSecret(DOCS.secret),
      nowSeconds: DOCS.ts,
    });
    expect(result).toEqual({ ok: true, id: DOCS.id, timestamp: DOCS.ts });
  });

  it("uses the real clock when nowSeconds is omitted (the docs vector is long expired)", () => {
    const result = verifySvixSignature({
      rawBody: Buffer.from(DOCS.body),
      headers: { "svix-id": DOCS.id, "svix-timestamp": String(DOCS.ts), "svix-signature": DOCS.signature },
      key: decodeSvixSecret(DOCS.secret),
    });
    expect(result).toEqual(failure("timestamp_out_of_window"));
  });

  it.each([
    ["last of two", `v1,AAAA v1,${valid()}`],
    ["first of two", `v1,${valid()} v1,AAAA`],
    ["after a wrong full-length digest", `v1,${digest(Buffer.from("another-key-0123456789"), ID, NOW, BODY)} v1,${valid()}`],
    ["after an unknown version", `v1a,AAAA v1,${valid()}`],
  ])("accepts a signature list when one v1 entry matches (%s)", (_label, signature) => {
    expect(verify(headers({ "svix-signature": signature }))).toMatchObject({ ok: true });
  });

  it.each(["v2", "v1a", "V1", ""])('rejects a correct digest under version "%s"', (version) => {
    expect(verify(headers({ "svix-signature": `${version},${valid()}` }))).toEqual(failure("bad_signature"));
  });

  it("rejects a bare digest with no version", () => {
    expect(verify(headers({ "svix-signature": valid() }))).toEqual(failure("bad_signature"));
  });

  it("rejects a signature made with a different key", () => {
    expect(verify(headers(), BODY, Buffer.from("attacker-key-0123456789"))).toEqual(failure("bad_signature"));
  });

  it("rejects a body with one byte changed", () => {
    const tampered = Buffer.from(BODY);
    tampered[tampered.length - 3] ^= 1;
    expect(verify(headers(), tampered)).toEqual(failure("bad_signature"));
  });

  it("rejects a changed message id", () => {
    expect(verify(headers({ "svix-id": "msg_unis" }))).toEqual(failure("bad_signature"));
  });

  it("rejects a changed timestamp that is still inside the window", () => {
    expect(verify(headers({ "svix-timestamp": String(NOW + 1) }))).toEqual(failure("bad_signature"));
  });

  it("is byte-exact: bodies that differ only in invalid UTF-8 bytes are not interchangeable", () => {
    const signed = Buffer.from([0x7b, 0xff, 0x7d]);
    const swapped = Buffer.from([0x7b, 0xfe, 0x7d]);
    const h = headers({ "svix-signature": `v1,${digest(KEY, ID, NOW, signed)}` });
    expect(verify(h, signed)).toMatchObject({ ok: true });
    expect(verify(h, swapped)).toEqual(failure("bad_signature"));
  });

  it.each([-301, 301, -600, 600])("rejects a correctly signed timestamp %i s from now", (offset) => {
    expect(verify(headers({}, NOW + offset))).toEqual(failure("timestamp_out_of_window"));
  });

  it.each([-300, -299, 0, 299, 300])("accepts a correctly signed timestamp %i s from now", (offset) => {
    expect(verify(headers({}, NOW + offset))).toEqual({ ok: true, id: ID, timestamp: NOW + offset });
  });

  it.each(["abc", "12.5", "-1", "1e9", ` ${NOW}`, `${NOW}abc`])(
    'rejects the timestamp "%s" even when it is signed',
    (ts) => {
      expect(verify(headers({}, ts))).toEqual(failure("bad_timestamp"));
    },
  );

  describe.each(["svix-id", "svix-timestamp", "svix-signature"])("header %s", (name) => {
    it("is required", () => {
      const h = headers();
      delete h[name];
      expect(verify(h)).toEqual(failure("missing_headers"));
    });

    it("is treated as missing when empty", () => {
      expect(verify(headers({ [name]: "" }))).toEqual(failure("missing_headers"));
    });

    it("is treated as missing when given as an array", () => {
      const h = headers();
      h[name] = [h[name] as string];
      expect(verify(h)).toEqual(failure("missing_headers"));
    });
  });

  it.each([
    "v1",
    "v1,",
    "v1,!!!!not-base64!!!!",
    "v1,AAAA",
    `v1,${Buffer.alloc(31).toString("base64")}`,
    `v1,${Buffer.alloc(33).toString("base64")}`,
    `v1,${Buffer.alloc(32).toString("base64")}`,
    `v1,${valid().slice(0, 20)}`,
    "   ",
    ",,,",
  ])('returns bad_signature without throwing for the entry "%s"', (signature) => {
    expect(verify(headers({ "svix-signature": signature }))).toEqual(failure("bad_signature"));
  });
});

describe("decodeSvixSecret", () => {
  it("decodes the docs secret to 18 bytes", () => {
    expect(decodeSvixSecret(DOCS.secret)).toHaveLength(18);
  });

  it("returns the base64-decoded key part, not the secret string", () => {
    expect(decodeSvixSecret(toSecret(KEY)).equals(KEY)).toBe(true);
  });

  it("accepts a 16-byte key", () => {
    expect(decodeSvixSecret(toSecret(Buffer.alloc(16, 7)))).toHaveLength(16);
  });

  it.each([
    ["empty", ""],
    ["no whsec_ prefix", "plainsecret"],
    ["base64 without the prefix", KEY.toString("base64")],
    ["a different six-character prefix", `WHSEC_${KEY.toString("base64")}`],
    ["prefix only", "whsec_"],
    ["non-base64 key", "whsec_!!!!"],
    ["trailing junk", `${toSecret(KEY)}!`],
    ["trailing newline", `${toSecret(KEY)}\n`],
    ["base64 that does not round-trip", `${toSecret(Buffer.alloc(24, 7))}A`],
    ["15-byte key", toSecret(Buffer.alloc(15, 7))],
  ])("throws SvixSecretError for %s", (_label, secret) => {
    expect(() => decodeSvixSecret(secret)).toThrow(SvixSecretError);
  });

  it("never puts the secret in the error message", () => {
    const secret = toSecret(Buffer.from("short-secret"));
    let message = "";
    try {
      decodeSvixSecret(secret);
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).not.toBe("");
    expect(message).not.toContain(secret.slice("whsec_".length));
  });
});

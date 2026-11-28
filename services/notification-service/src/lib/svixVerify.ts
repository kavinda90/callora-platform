/**
 * Svix webhook verification (the scheme Resend uses), on node:crypto.
 *
 *   headers   : svix-id, svix-timestamp, svix-signature
 *   signature : space-delimited list of "v1,<base64 HMAC-SHA256>"
 *   signed    : `${id}.${timestamp}.${rawBody}`
 *   key       : base64-decoded secret without the "whsec_" prefix
 */
import crypto from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";

const SECRET_PREFIX = "whsec_";
const SECRET_PATTERN = /^whsec_[A-Za-z0-9+/]+={0,2}$/;
const MIN_KEY_BYTES = 16;
const SHA256_BYTES = 32;
const DEFAULT_TOLERANCE_SECONDS = 300;

/** The configured signing secret is unusable. Messages never include the secret. */
export class SvixSecretError extends Error {}

export function decodeSvixSecret(secret: string): Buffer {
  if (!SECRET_PATTERN.test(secret)) {
    throw new SvixSecretError("webhook secret is not in whsec_<base64> format");
  }
  const encoded = secret.slice(SECRET_PREFIX.length);
  const key = Buffer.from(encoded, "base64");
  // Buffer.from() silently drops what it cannot decode, so require a round-trip.
  if (key.toString("base64") !== encoded) {
    throw new SvixSecretError("webhook secret key is not valid base64");
  }
  if (key.length < MIN_KEY_BYTES) {
    throw new SvixSecretError("webhook secret key is too short");
  }
  return key;
}

export type SvixVerifyResult =
  | { ok: true; id: string; timestamp: number }
  | { ok: false; reason: "missing_headers" | "bad_timestamp" | "timestamp_out_of_window" | "bad_signature" };

export function verifySvixSignature(input: {
  rawBody: Buffer;
  headers: IncomingHttpHeaders;
  key: Buffer;
  nowSeconds?: number;
  toleranceSeconds?: number;
}): SvixVerifyResult {
  const {
    rawBody,
    headers,
    key,
    nowSeconds = Math.floor(Date.now() / 1000),
    toleranceSeconds = DEFAULT_TOLERANCE_SECONDS,
  } = input;

  const id = headers["svix-id"];
  const ts = headers["svix-timestamp"];
  const signatures = headers["svix-signature"];
  if (
    typeof id !== "string" || !id ||
    typeof ts !== "string" || !ts ||
    typeof signatures !== "string" || !signatures
  ) {
    return { ok: false, reason: "missing_headers" };
  }

  if (!/^\d+$/.test(ts)) return { ok: false, reason: "bad_timestamp" };
  const timestamp = Number(ts);
  if (Math.abs(nowSeconds - timestamp) > toleranceSeconds) {
    return { ok: false, reason: "timestamp_out_of_window" };
  }

  // Sign over bytes so the body is never re-encoded.
  const expected = crypto
    .createHmac("sha256", key)
    .update(Buffer.concat([Buffer.from(`${id}.${ts}.`), rawBody]))
    .digest();

  const matched = signatures.split(" ").some((entry) => {
    const [version, value] = entry.split(",");
    if (version !== "v1" || !value) return false;
    const candidate = Buffer.from(value, "base64");
    return candidate.length === SHA256_BYTES && crypto.timingSafeEqual(candidate, expected);
  });

  return matched ? { ok: true, id, timestamp } : { ok: false, reason: "bad_signature" };
}

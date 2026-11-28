/**
 * Per-send reply tokens (CAL-032, D-006).
 *
 * Every cold email carries a Reply-To address `r-<sendId>-<mac>@<COLD_EMAIL_REPLY_DOMAIN>`.
 * An inbound reply is attributed to a tenant only if one of its recipient addresses
 * carries a token whose MAC verifies. The org is then read from our own ColdSend row,
 * never from the payload, the From address or the receiving domain.
 *
 *   mac = first 24 lowercase hex chars of HMAC-SHA256(trackSecret(), "cold-reply:v1:" + sendId)
 *
 * The HMAC input is domain-separated from the tracking hash (which is public in click/open
 * URLs), so a tracking hash can never be replayed as a reply token.
 *
 * Case handling: mail systems may lower-case local parts. Tokens are therefore lower-case
 * only: sendId must be [a-z0-9] (cuids are) and the mac is lower-case hex. Parsing lower-cases
 * the address before matching. A sendId outside that alphabet gets no token (fail safe).
 *
 * Nothing here logs an address, a token or a subject.
 */

import crypto from "node:crypto";
import { trackSecret } from "./coldEmailRender.js";

const TOKEN_RE = /^r-([a-z0-9]{20,40})-([0-9a-f]{24})$/;
const TOKEN_SHAPE_RE = /^r-[a-z0-9]{20,40}-[0-9a-f]{24}$/;
const SEND_ID_RE = /^[a-z0-9]{20,40}$/;
const MAC_HEX_LEN = 24;

function replyDomain(): string | null {
  const d = (process.env.COLD_EMAIL_REPLY_DOMAIN ?? "").trim().toLowerCase();
  return d ? d : null;
}

function macFor(sendId: string): string {
  return crypto
    .createHmac("sha256", trackSecret())
    .update(`cold-reply:v1:${sendId}`)
    .digest("hex")
    .slice(0, MAC_HEX_LEN);
}

/** "Name <a@b.c>" or "a@b.c" → { local, domain } (lower-cased), or null. Never throws. */
function splitAddress(address: unknown): { local: string; domain: string } | null {
  if (typeof address !== "string") return null;
  const bare = (address.match(/<([^<>]*)>\s*$/)?.[1] ?? address).trim().toLowerCase();
  const at = bare.lastIndexOf("@");
  if (at <= 0 || at === bare.length - 1) return null;
  return { local: bare.slice(0, at), domain: bare.slice(at + 1) };
}

/** Token address for a send, or null when COLD_EMAIL_REPLY_DOMAIN is unset/blank or the id is unusable. */
export function replyAddressFor(sendId: string): string | null {
  const domain = replyDomain();
  if (!domain || !SEND_ID_RE.test(sendId)) return null;
  return `r-${sendId}-${macFor(sendId)}@${domain}`;
}

/** True when the local part has the token shape (MAC not checked). */
export function looksLikeReplyToken(address: string): boolean {
  const parts = splitAddress(address);
  return !!parts && TOKEN_SHAPE_RE.test(parts.local);
}

/** The sendId if the address carries a token with a valid MAC; null otherwise. The domain is ignored. Never throws. */
export function parseReplyToken(address: string): string | null {
  try {
    const parts = splitAddress(address);
    if (!parts) return null;
    const m = TOKEN_RE.exec(parts.local);
    if (!m) return null;
    const [, sendId, mac] = m;
    const expected = Buffer.from(macFor(sendId), "utf8");
    const given = Buffer.from(mac, "utf8");
    if (expected.length !== given.length) return null;
    return crypto.timingSafeEqual(expected, given) ? sendId : null;
  } catch {
    return null; // misconfigured secret or anything unexpected: fail closed
  }
}

/** A token address (valid MAC) or any address at the reply domain. Tenants may not configure these as reply-to. */
export function isReservedReplyAddress(address: string): boolean {
  try {
    if (parseReplyToken(address) !== null) return true;
    const domain = replyDomain();
    const parts = splitAddress(address);
    return !!domain && !!parts && parts.domain === domain;
  } catch {
    return false;
  }
}

/**
 * Reply-To for a cold send.
 * - domain unset: today's value exactly (`configured ?? undefined`); fromEmail is not used.
 * - domain set: [configured ?? fromEmail, token], or just the token when that first address is
 *   missing or reserved (D-006).
 * - a reserved first address is dropped so a tenant cannot name another send's token address.
 */
export function buildReplyTo(args: {
  sendId: string;
  configured: string | null;
  fromEmail?: string | null;
}): string | string[] | undefined {
  const token = replyAddressFor(args.sendId);
  if (!token) return args.configured ?? undefined;

  let first = args.configured ?? args.fromEmail ?? null;
  if (first && isReservedReplyAddress(first)) {
    console.warn(`[cold-send] reserved reply-to dropped sendId=${args.sendId}`);
    first = null;
  }
  return first ? [first, token] : token;
}

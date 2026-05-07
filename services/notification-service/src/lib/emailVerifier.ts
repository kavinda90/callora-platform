/**
 * Free email verifier — Wave A.
 *
 * Strategy (no API cost):
 *   1. Syntax + RFC-ish regex (rejects obvious malformed)
 *   2. Domain in disposable blocklist          → DISPOSABLE
 *   3. Local part is a role account            → ROLE
 *   4. DNS MX lookup                           → INVALID if no MX
 *   5. Otherwise                               → VALID (best-effort)
 *
 * Catch-all detection requires SMTP probing, which is brittle and gets us
 * blocked. We mark anything that survives the above as VALID and let the
 * sending pipeline catch hard bounces (which auto-suppress).
 *
 * Results are cached for 90 days in `ColdEmailVerification`. Caller should
 * use `verifyAndCache` so repeated launches don't repeat DNS lookups.
 *
 * `provider` is recorded on each row so we can swap in ZeroBounce / Bouncer
 * later without a migration — fresh checks just write a new provider tag.
 */

import { promises as dns } from "node:dns";
import { prisma } from "@callora/shared";

const VERIFIER_NAME = "internal_mx";
const CACHE_TTL_DAYS = 90;

// Reasonable shortlist — extend over time. Pulled from common public lists.
const DISPOSABLE_DOMAINS = new Set([
  "mailinator.com",
  "guerrillamail.com",
  "guerrillamail.info",
  "sharklasers.com",
  "tempmail.com",
  "tempmail.io",
  "tempmail.net",
  "10minutemail.com",
  "10minutemail.net",
  "trashmail.com",
  "yopmail.com",
  "throwawaymail.com",
  "fakeinbox.com",
  "getnada.com",
  "maildrop.cc",
  "mintemail.com",
  "mohmal.com",
  "spamgourmet.com",
  "mytemp.email",
  "dispostable.com",
]);

const ROLE_LOCAL_PARTS = new Set([
  "abuse",
  "admin",
  "administrator",
  "billing",
  "compliance",
  "contact",
  "feedback",
  "help",
  "hostmaster",
  "info",
  "marketing",
  "noreply",
  "no-reply",
  "office",
  "postmaster",
  "press",
  "privacy",
  "root",
  "sales",
  "security",
  "spam",
  "support",
  "sysadmin",
  "team",
  "webmaster",
]);

// Anchored, reasonable upper bounds. Not RFC-perfect (perfect requires a
// real parser), but rejects every garbage input we've seen in practice.
const SYNTAX_RE = /^[a-z0-9._%+-]{1,64}@[a-z0-9.-]{1,253}\.[a-z]{2,63}$/i;

export type VerificationResult =
  | "VALID"
  | "INVALID"
  | "RISKY"
  | "DISPOSABLE"
  | "ROLE"
  | "UNKNOWN";

export interface VerifyResult {
  email: string;
  result: VerificationResult;
  reason?: string;
  mxHost?: string;
}

function normalize(email: string): string {
  return email.trim().toLowerCase();
}

async function resolveMx(domain: string): Promise<string | null> {
  try {
    const records = await dns.resolveMx(domain);
    if (!records.length) return null;
    records.sort((a, b) => a.priority - b.priority);
    return records[0].exchange;
  } catch {
    return null;
  }
}

/** Pure verification (no DB). Used by /verify/preview endpoints. */
export async function verifyEmail(emailRaw: string): Promise<VerifyResult> {
  const email = normalize(emailRaw);
  if (!SYNTAX_RE.test(email)) {
    return { email, result: "INVALID", reason: "syntax" };
  }
  const [local, domain] = email.split("@");
  if (DISPOSABLE_DOMAINS.has(domain)) {
    return { email, result: "DISPOSABLE", reason: "disposable_domain" };
  }
  if (ROLE_LOCAL_PARTS.has(local)) {
    return { email, result: "ROLE", reason: "role_account" };
  }
  const mxHost = await resolveMx(domain);
  if (!mxHost) {
    return { email, result: "INVALID", reason: "no_mx" };
  }
  return { email, result: "VALID", mxHost };
}

/**
 * Cache-first verification. Returns the cached row if it has not expired,
 * otherwise verifies fresh and upserts.
 */
export async function verifyAndCache(emailRaw: string): Promise<VerifyResult> {
  const email = normalize(emailRaw);
  const now = new Date();

  const cached = await prisma.coldEmailVerification.findUnique({
    where: { email },
  });
  if (cached && cached.expiresAt > now) {
    return {
      email,
      result: cached.result as VerificationResult,
      reason: cached.reason ?? undefined,
      mxHost: cached.mxHost ?? undefined,
    };
  }

  const fresh = await verifyEmail(email);
  const expiresAt = new Date(
    now.getTime() + CACHE_TTL_DAYS * 24 * 60 * 60 * 1000,
  );

  await prisma.coldEmailVerification.upsert({
    where: { email },
    update: {
      result: fresh.result,
      provider: VERIFIER_NAME,
      mxHost: fresh.mxHost ?? null,
      reason: fresh.reason ?? null,
      checkedAt: now,
      expiresAt,
    },
    create: {
      email,
      result: fresh.result,
      provider: VERIFIER_NAME,
      mxHost: fresh.mxHost ?? null,
      reason: fresh.reason ?? null,
      checkedAt: now,
      expiresAt,
    },
  });

  return fresh;
}

/** True if the result is safe to send to. */
export function isSendable(result: VerificationResult): boolean {
  return result === "VALID";
}

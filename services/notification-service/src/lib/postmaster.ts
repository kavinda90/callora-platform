/**
 * Google Postmaster Tools v1 client — Wave D.
 *
 * Pulls per-domain spam-rate, IP reputation, and authentication pass rates
 * once per day. Auths via service-account JWT (RS256) — no extra npm deps,
 * uses Node's crypto + a built-in fetch.
 *
 * The service account JSON must be the FULL credentials JSON, stored as a
 * single string in `GOOGLE_POSTMASTER_SERVICE_ACCOUNT`. The account must be
 * granted as a delegated user/owner inside Postmaster Tools for each pool
 * domain.
 *
 * If the secret is unset OR the API returns 4xx, the helpers return null
 * and the warmup worker falls back to webhook-derived scoring (Wave B).
 */

import crypto from "node:crypto";
import { logger, describeVendorError } from "@callora/shared";
import { getServiceSecret } from "../config.js";

const POSTMASTER_BASE = "https://gmailpostmastertools.googleapis.com/v1";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const SCOPE = "https://www.googleapis.com/auth/postmaster.readonly";

interface ServiceAccount {
  client_email: string;
  private_key: string;
  token_uri?: string;
}

let cachedToken: { token: string; expiresAt: number } | null = null;

async function loadServiceAccount(): Promise<ServiceAccount | null> {
  let raw: string;
  try {
    raw = await getServiceSecret("GOOGLE_POSTMASTER_SERVICE_ACCOUNT");
  } catch {
    return null;
  }
  if (!raw) return null;
  try {
    return JSON.parse(raw) as ServiceAccount;
  } catch (err) {
    logger.warn(
      { err: describeVendorError(err) },
      "[postmaster] service account JSON parse failed",
    );
    return null;
  }
}

function base64UrlEncode(buf: Buffer | string): string {
  return Buffer.from(buf)
    .toString("base64")
    .replace(/=/g, "")
    .replace(/\+/g, "-")
    .replace(/\//g, "_");
}

async function mintAccessToken(): Promise<string | null> {
  if (cachedToken && cachedToken.expiresAt > Date.now() + 60_000) {
    return cachedToken.token;
  }
  const sa = await loadServiceAccount();
  if (!sa) return null;

  const now = Math.floor(Date.now() / 1000);
  const header = { alg: "RS256", typ: "JWT" };
  const claims = {
    iss: sa.client_email,
    scope: SCOPE,
    aud: sa.token_uri || TOKEN_URL,
    exp: now + 3600,
    iat: now,
  };
  const signingInput = `${base64UrlEncode(JSON.stringify(header))}.${base64UrlEncode(JSON.stringify(claims))}`;

  const signer = crypto.createSign("RSA-SHA256");
  signer.update(signingInput);
  signer.end();
  const signature = signer.sign(sa.private_key);
  const assertion = `${signingInput}.${base64UrlEncode(signature)}`;

  const body = new URLSearchParams({
    grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
    assertion,
  });
  const res = await fetch(sa.token_uri || TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
  });
  if (!res.ok) {
    logger.warn(
      { status: res.status },
      "[postmaster] token mint failed",
    );
    return null;
  }
  const json = (await res.json()) as { access_token: string; expires_in: number };
  cachedToken = {
    token: json.access_token,
    expiresAt: Date.now() + json.expires_in * 1000,
  };
  return cachedToken.token;
}

export interface DomainTrafficStat {
  date: string; // YYYY-MM-DD
  spamRate?: number;          // 0..1
  ipReputations?: Array<{ reputation: string; ipCount: number }>;
  domainReputation?: string;  // HIGH | MEDIUM | LOW | BAD
  spfSuccessRatio?: number;
  dkimSuccessRatio?: number;
  dmarcSuccessRatio?: number;
}

/**
 * Fetch yesterday's traffic stats for a domain. Returns null if no data
 * (new domain or low volume) or if Postmaster isn't configured.
 *
 * Domain key in Postmaster URLs is `gmail.com` style (no scheme, no path),
 * URL-encoded.
 */
export async function fetchYesterdayStats(
  domain: string,
): Promise<DomainTrafficStat | null> {
  const token = await mintAccessToken();
  if (!token) return null;

  const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const y = yesterday.getUTCFullYear();
  const m = String(yesterday.getUTCMonth() + 1).padStart(2, "0");
  const d = String(yesterday.getUTCDate()).padStart(2, "0");
  const dateStr = `${y}-${m}-${d}`;

  const url = `${POSTMASTER_BASE}/domains/${encodeURIComponent(domain)}/trafficStats/${dateStr}`;

  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (res.status === 404) return null; // no data for that day
  if (!res.ok) {
    logger.warn(
      { domain, status: res.status },
      "[postmaster] traffic stats fetch failed",
    );
    return null;
  }

  const j = (await res.json()) as Record<string, unknown>;
  const ipReps = j.ipReputations as Array<{
    reputation: string;
    ipCount: string | number;
  }> | undefined;

  return {
    date: dateStr,
    spamRate:
      typeof j.spammyFeedbackLoops === "object" && j.spammyFeedbackLoops
        ? undefined
        : (j.userReportedSpamRatio as number | undefined),
    ipReputations: ipReps?.map((r) => ({
      reputation: r.reputation,
      ipCount: typeof r.ipCount === "string" ? Number(r.ipCount) : r.ipCount,
    })),
    domainReputation: j.domainReputation as string | undefined,
    spfSuccessRatio: j.spfSuccessRatio as number | undefined,
    dkimSuccessRatio: j.dkimSuccessRatio as number | undefined,
    dmarcSuccessRatio: j.dmarcSuccessRatio as number | undefined,
  };
}

export function summarizeIpReputation(
  ipReps?: Array<{ reputation: string; ipCount: number }>,
): string | undefined {
  if (!ipReps || !ipReps.length) return undefined;
  // Worst-of: BAD > LOW > MEDIUM > HIGH
  const order = ["BAD", "LOW", "MEDIUM", "HIGH"];
  for (const r of order) {
    if (ipReps.find((x) => x.reputation === r && x.ipCount > 0)) return r;
  }
  return ipReps[0].reputation;
}

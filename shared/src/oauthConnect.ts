import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

/**
 * The `state` of a connection to another product (GoHighLevel, a calendar). It names
 * the organisation, signed, and is tied to the browser that started (CAL-084): the
 * frontend keeps `browserKey` in a cookie, and the callback refuses anyone without it.
 * Otherwise someone could send their own link to another person, whose account would
 * then be connected to the sender's organisation.
 */
export type ConnectKind = "ghl" | "calendar";

const MINUTES: Record<ConnectKind, number> = { ghl: 15, calendar: 10 };
/** The frontend sets these (`frontend/src/lib/connectKey.ts`), for the callback's path only. */
export const CONNECT_COOKIES: Record<ConnectKind, { name: string; path: string }> = {
  ghl: { name: "callora_connect_ghl", path: "/api/ghl-oauth" },
  calendar: { name: "callora_connect_calendar", path: "/api/calendar-oauth" },
};

export interface ConnectClaims {
  organizationId: string;
  /** Which calendar. */
  provider?: string;
}

const hash = (text: string) => createHash("sha256").update(text).digest("base64url");
const same = (a: string, b: string) => timingSafeEqual(Buffer.from(hash(a)), Buffer.from(hash(b)));

function sign(body: string): string {
  const secret = process.env.NEXTAUTH_SECRET;
  // Never defaulted (CAL-019).
  if (!secret) throw new Error("NEXTAUTH_SECRET is not configured");
  return createHmac("sha256", secret).update(body).digest("base64url");
}

export function startConnection(kind: ConnectKind, claims: ConnectClaims): { state: string; browserKey: string } {
  const browserKey = randomBytes(32).toString("base64url");
  const body = Buffer.from(JSON.stringify({ ...claims, kind, key: hash(browserKey), ts: Date.now() })).toString("base64url");
  return { state: `${body}.${sign(body)}`, browserKey };
}

function cookie(header: string | undefined, name: string): string | undefined {
  for (const part of (header ?? "").split(";")) {
    const at = part.indexOf("=");
    if (at > 0 && part.slice(0, at).trim() === name) return part.slice(at + 1).trim();
  }
  return undefined;
}

/** Never throws. "invalid": forged, changed or too old. "other_browser": right, but not started here. */
export function finishConnection(
  kind: ConnectKind,
  state: string,
  cookieHeader: string | undefined,
): ConnectClaims | "invalid" | "other_browser" {
  try {
    const [body, signature] = state.split(".");
    if (!body || !signature || !same(signature, sign(body))) return "invalid";
    const claims = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as Record<string, unknown>;
    const { organizationId, provider, key, ts } = claims;
    if (claims.kind !== kind || typeof organizationId !== "string" || typeof key !== "string") return "invalid";
    if (typeof ts !== "number" || Date.now() - ts > MINUTES[kind] * 60_000) return "invalid";
    const browserKey = cookie(cookieHeader, CONNECT_COOKIES[kind].name);
    if (!browserKey || !same(hash(browserKey), key)) return "other_browser";
    return { organizationId, ...(typeof provider === "string" ? { provider } : {}) };
  } catch {
    return "invalid";
  }
}

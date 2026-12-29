import jwt from "jsonwebtoken";
import { randomUUID } from "node:crypto";
import type { PrismaClient } from "../prisma/generated/index.js"; // type only: must be erased

export { LoginGuard } from "./loginGuard.js";

export interface TenantTokenPayload {
  userId: string;
  organizationId: string;
  role: string;
  email?: string;
  tokenVersion?: number;
  jti?: string;
  iat?: number;
  exp?: number;
}

export interface PlatformTokenPayload {
  platformUserId: string;
  email: string;
  isSuperAdmin: boolean;
  iat?: number;
  exp?: number;
}

export function verifyTenantToken(token: string): TenantTokenPayload {
  const secret = process.env.NEXTAUTH_SECRET;
  if (!secret) {
    throw new Error("NEXTAUTH_SECRET is not configured");
  }
  return jwt.verify(token, secret) as TenantTokenPayload;
}

export function verifyPlatformToken(token: string): PlatformTokenPayload {
  const secret = process.env.PLATFORM_JWT_SECRET;
  if (!secret) {
    throw new Error("PLATFORM_JWT_SECRET is not configured");
  }
  return jwt.verify(token, secret) as PlatformTokenPayload;
}

/**
 * Sign a tenant access token. Always includes `tokenVersion` (defaults to 0)
 * and a fresh `jti` so revocation + replay-tracking work uniformly across the
 * monolith and auth-service.
 */
export function signTenantAccessToken(args: {
  userId: string;
  organizationId: string;
  email: string;
  role: string;
  tokenVersion?: number | null;
  expiresIn?: string;
}): string {
  const secret = process.env.NEXTAUTH_SECRET;
  if (!secret) throw new Error("NEXTAUTH_SECRET is not configured");
  return jwt.sign(
    {
      userId: args.userId,
      organizationId: args.organizationId,
      email: args.email,
      role: args.role,
      tokenVersion: args.tokenVersion ?? 0,
      jti: randomUUID(),
    },
    secret,
    { expiresIn: args.expiresIn ?? "7d" } as jwt.SignOptions
  );
}

export type TenantSession =
  | {
      ok: true;
      user: TenantTokenPayload & { email: string };
      emailVerified: boolean;
      /** "CANCELED" whenever `deletionRequested`, so every status gate refuses it. */
      orgStatus: string;
      deletionRequested: boolean;
    }
  | { ok: false; status: 401 | 500 | 503; error: string };

const TOKEN_REVOKED = { ok: false, status: 401, error: "Unauthorized: Token revoked" } as const;
const INVALID_TOKEN = { ok: false, status: 401, error: "Unauthorized: Invalid token" } as const;

/** Claims the lookup and comparison depend on. An undefined id must never reach Prisma. */
function hasSessionClaims(claims: TenantTokenPayload): boolean {
  const isId = (v: unknown) => typeof v === "string" && v.length > 0;
  return (
    isId(claims.userId) &&
    isId(claims.organizationId) &&
    isId(claims.role) &&
    typeof claims.tokenVersion === "number"
  );
}

/**
 * Never throws. The only way a service may accept a tenant login token.
 *
 * The token's version, organisation and role must all match the user's row, so
 * a password reset, role change or deletion ends old sessions at once. Org
 * status and email verification are returned for the caller to enforce. Not
 * cached: one read per request. (CAL-061)
 */
export async function checkTenantSession(
  db: Pick<PrismaClient, "user">,
  authorization: string | undefined
): Promise<TenantSession> {
  if (!authorization?.startsWith("Bearer ")) {
    return { ok: false, status: 401, error: "Unauthorized: Missing token" };
  }

  // A missing secret must fail closed as a server fault. (CAL-019)
  if (!process.env.NEXTAUTH_SECRET) {
    console.error("[auth] NEXTAUTH_SECRET is not set; rejecting request (CAL-019)");
    return { ok: false, status: 500, error: "Server misconfigured" };
  }

  let claims: TenantTokenPayload;
  try {
    // The whole rest, as the gateway reads it for its limits (CAL-094).
    claims = verifyTenantToken(authorization.slice("Bearer ".length).trim());
  } catch {
    return INVALID_TOKEN;
  }
  if (!claims || !hasSessionClaims(claims)) return TOKEN_REVOKED;

  const lookup = () =>
    db.user.findUnique({
      where: { id: claims.userId },
      select: {
        tokenVersion: true,
        organizationId: true,
        role: true,
        emailVerified: true,
        deletedAt: true,
        organization: { select: { status: true, gdprDeletedAt: true } },
      },
    });
  let row: Awaited<ReturnType<typeof lookup>>;
  try {
    row = await lookup();
  } catch (err: unknown) {
    // Name and code only: a Prisma message can carry query values and internals.
    const { name, code } = (err ?? {}) as { name?: unknown; code?: unknown };
    console.error("[auth] session lookup failed", { name, code });
    return { ok: false, status: 503, error: "Service temporarily unavailable" };
  }

  if (
    !row?.organization ||
    // Removed from the team (CAL-259); findUnique doesn't hide them.
    row.deletedAt ||
    row.tokenVersion !== claims.tokenVersion ||
    row.organizationId !== claims.organizationId ||
    row.role !== claims.role
  ) {
    return TOKEN_REVOKED;
  }

  const deletionRequested = Boolean(row.organization.gdprDeletedAt);
  return {
    ok: true,
    user: { ...claims, email: claims.email ?? "" },
    emailVerified: row.emailVerified,
    orgStatus: deletionRequested ? "CANCELED" : row.organization.status,
    deletionRequested,
  };
}

// =====================================================================
// Password complexity policy (Phase 1, Agent 3).
// Mirrors backend/src/lib/passwordPolicy.ts exactly so the monolith and
// every microservice apply identical rules.
// =====================================================================

export interface PasswordChecks {
  minLength: boolean;
  uppercase: boolean;
  lowercase: boolean;
  digit: boolean;
  special: boolean;
}

const SPECIAL_RE = /[^A-Za-z0-9]/;

export function passwordChecks(pw: string): PasswordChecks {
  return {
    minLength: pw.length >= 8,
    uppercase: /[A-Z]/.test(pw),
    lowercase: /[a-z]/.test(pw),
    digit: /[0-9]/.test(pw),
    special: SPECIAL_RE.test(pw),
  };
}

export function isStrongPassword(pw: string): boolean {
  const c = passwordChecks(pw);
  return c.minLength && c.uppercase && c.lowercase && c.digit && c.special;
}

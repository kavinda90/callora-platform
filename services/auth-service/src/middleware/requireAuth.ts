import { Request, Response, NextFunction } from "express";
import { checkTenantSession, prisma } from "@callora/shared";

export interface AuthRequest extends Request {
  user?: {
    userId: string;
    organizationId: string;
    email: string;
    role: string;
  };
}

/**
 * Internal factory: builds the auth middleware. When `enforceVerified` is true
 * (the default), the request is rejected with 403 EMAIL_NOT_VERIFIED for users
 * whose `emailVerified` flag is still false.
 */
function buildAuthMiddleware(enforceVerified: boolean) {
  return async (req: Request, res: Response, next: NextFunction) => {
    const session = await checkTenantSession(prisma, req.headers.authorization);
    if (session.ok !== true) {
      return res.status(session.status).json({ error: session.error });
    }

    if (enforceVerified && !session.emailVerified) {
      return res.status(403).json({
        error: "EMAIL_NOT_VERIFIED",
        message: "Please verify your email first",
      });
    }

    if (session.orgStatus === "SUSPENDED" || session.orgStatus === "CANCELED") {
      return res.status(402).json({
        error: "Account suspended. Please update your billing or contact support.",
      });
    }

    (req as AuthRequest).user = session.user;
    next();
  };
}

/** Full auth check: token valid + email verified + org not suspended */
export const requireAuth = buildAuthMiddleware(true);

/** Token valid + org not suspended, but email verification NOT enforced.
 *  Use only on routes that must be accessible before verification (e.g. resend-verify). */
export const requireAuthAllowUnverified = buildAuthMiddleware(false);

/**
 * Session check only: no org-status or email-verified rule. For `/api/me`,
 * which tenants with a billing problem must still be able to reach. An
 * organisation that is being deleted can read there but change nothing (CAL-070).
 */
export async function requireAuthAnyOrgStatus(req: Request, res: Response, next: NextFunction) {
  const session = await checkTenantSession(prisma, req.headers.authorization);
  if (session.ok !== true) {
    return res.status(session.status).json({ error: session.error });
  }
  if (session.deletionRequested && req.method !== "GET" && req.method !== "HEAD") {
    return res.status(402).json({ error: "This organization is being deleted." });
  }
  (req as AuthRequest).user = session.user;
  next();
}

const BLOCKED_STATUSES = new Set(["PAST_DUE", "SUSPENDED", "CANCELED"]);

/**
 * For what only an admin of a paying account may change, such as
 * `provisioning/start`, which can buy a phone number: refuses
 * overdue, suspended, cancelled and being-deleted organisations, then anyone but
 * an ADMIN. No email-verified rule (CAL-071).
 */
export async function requireAuthNotBlocked(req: Request, res: Response, next: NextFunction) {
  const session = await checkTenantSession(prisma, req.headers.authorization);
  if (session.ok !== true) {
    return res.status(session.status).json({ error: session.error });
  }
  if (session.deletionRequested || BLOCKED_STATUSES.has(session.orgStatus)) {
    return res.status(402).json({
      error: session.deletionRequested
        ? "This organization is being deleted."
        : "Account suspended. Please update your billing or contact support.",
      status: session.orgStatus,
    });
  }
  if (session.user.role !== "ADMIN") {
    return res.status(403).json({ error: "Forbidden: Insufficient permissions" });
  }
  (req as AuthRequest).user = session.user;
  next();
}

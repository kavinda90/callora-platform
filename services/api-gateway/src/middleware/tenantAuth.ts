import type { Request, Response, NextFunction } from "express";
import jwt from "jsonwebtoken";

interface TenantJwtPayload {
  sub?: string;
  userId?: string;
  id?: string;
  organizationId?: string;
  role?: string;
  [key: string]: unknown;
}

const SECRET = process.env.NEXTAUTH_SECRET;

/**
 * Rate-limit key: the user of a correctly signed login, else null (limit by IP).
 * The frontend server calls the API from one address, so an IP limit alone makes
 * all customers share one allowance (CAL-072). With the token's version, so that a
 * login from before a password reset can't use up its owner's (CAL-094).
 * Never use this to authorise.
 */
export function rateLimitUser(req: Request): string | null {
  const header = req.headers.authorization;
  if (!SECRET || !header?.startsWith("Bearer ")) return null;
  try {
    const decoded = jwt.verify(header.slice("Bearer ".length).trim(), SECRET) as TenantJwtPayload;
    const userId = decoded.userId ?? decoded.sub ?? decoded.id;
    return typeof userId === "string" && userId ? `user:${userId}:${Number(decoded.tokenVersion) || 0}` : null;
  } catch {
    return null;
  }
}

export default function tenantAuth(
  req: Request,
  res: Response,
  next: NextFunction
): void {
  if (!SECRET) {
    res.status(500).json({ error: "NEXTAUTH_SECRET not configured" });
    return;
  }

  const header = req.headers["authorization"];
  if (!header || Array.isArray(header) || !header.startsWith("Bearer ")) {
    res.status(401).json({ error: "Missing or invalid Authorization header" });
    return;
  }

  const token = header.slice("Bearer ".length).trim();
  if (!token) {
    res.status(401).json({ error: "Missing bearer token" });
    return;
  }

  try {
    const decoded = jwt.verify(token, SECRET) as TenantJwtPayload;

    const userId = decoded.userId ?? decoded.sub ?? decoded.id;
    const { organizationId, role } = decoded;
    // Other tokens carry the same signature, such as an unsubscribe link's.
    if (!userId || !organizationId) {
      res.status(401).json({ error: "Invalid or expired token" });
      return;
    }

    req.headers["x-user-id"] = String(userId);
    req.headers["x-organization-id"] = String(organizationId);
    if (role) req.headers["x-user-role"] = String(role);

    next();
  } catch {
    res.status(401).json({ error: "Invalid or expired token" });
  }
}

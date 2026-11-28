import { Request, Response, NextFunction } from "express";
import jwt from "jsonwebtoken";
import { prisma } from "@callora/shared";

/**
 * Read at use time and never defaulted: without the real secret, platform auth
 * fails closed instead of accepting tokens signed with a public string. (CAL-019)
 */
function platformSecret(): string | null {
  return process.env.PLATFORM_JWT_SECRET || null;
}

export interface PlatformAuthRequest extends Request {
  platformUser?: {
    id: string;
    email: string;
    isSuperAdmin: boolean;
  };
}

export const authenticatePlatform = async (
  req: Request,
  res: Response,
  next: NextFunction
) => {
  const authHeader = req.headers.authorization;

  if (!authHeader?.startsWith("Bearer ")) {
    return res.status(401).json({ error: "Unauthorized: Missing token" });
  }

  const token = authHeader.split(" ")[1];

  try {
    const secret = platformSecret();
    if (!secret) {
      console.error("[platform-auth] PLATFORM_JWT_SECRET is not set; rejecting request (CAL-019)");
      return res.status(500).json({ error: "Server misconfigured" });
    }
    const decoded = jwt.verify(token, secret) as any;
    const platformUser = await prisma.platformUser.findUnique({
      where: { id: decoded.id },
      select: { id: true, email: true, isSuperAdmin: true },
    });
    if (!platformUser) {
      return res.status(401).json({ error: "Platform user not found" });
    }
    (req as PlatformAuthRequest).platformUser = platformUser;
    next();
  } catch {
    return res.status(401).json({ error: "Unauthorized: Invalid token" });
  }
};

export const requireSuperAdmin = (
  req: Request,
  res: Response,
  next: NextFunction
) => {
  const pu = (req as PlatformAuthRequest).platformUser;
  if (!pu?.isSuperAdmin) {
    return res.status(403).json({ error: "Super-admin required" });
  }
  next();
};

export function signPlatformToken(payload: { id: string; email: string }) {
  const secret = platformSecret();
  if (!secret) throw new Error("PLATFORM_JWT_SECRET is not configured");
  return jwt.sign(payload, secret, { expiresIn: "12h" });
}

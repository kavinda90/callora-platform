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

export const authenticate = async (
  req: Request,
  res: Response,
  next: NextFunction
) => {
  const session = await checkTenantSession(prisma, req.headers.authorization);
  if (session.ok !== true) {
    return res.status(session.status).json({ error: session.error });
  }

  const { orgStatus } = session;

  if (orgStatus === "SUSPENDED" || orgStatus === "CANCELED") {
    return res.status(402).json({
      error: "Organization access blocked",
      status: orgStatus,
    });
  }

  if (orgStatus === "PAST_DUE") {
    return res.status(402).json({
      error: "Payment required",
      status: orgStatus,
    });
  }

  (req as AuthRequest).user = session.user;
  next();
};

export const requireRole = (...roles: string[]) =>
  (req: Request, res: Response, next: NextFunction) => {
    const user = (req as AuthRequest).user;
    if (!user || !roles.includes(user.role)) {
      return res.status(403).json({ error: "Forbidden: Insufficient permissions" });
    }
    next();
  };

export default authenticate;

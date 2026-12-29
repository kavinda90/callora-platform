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

/** The organisation status gate. Answers 402 and returns true when blocked. */
const refusedByStatus = (res: Response, orgStatus: string): boolean => {
  if (orgStatus === "SUSPENDED" || orgStatus === "CANCELED") {
    res.status(402).json({
      error: "Organization access blocked",
      status: orgStatus,
    });
    return true;
  }

  if (orgStatus === "PAST_DUE") {
    res.status(402).json({
      error: "Payment required",
      status: orgStatus,
    });
    return true;
  }

  return false;
};

const tenantAuth =
  (options: { admitEveryAdmin: boolean }) =>
  async (req: Request, res: Response, next: NextFunction) => {
    const session = await checkTenantSession(prisma, req.headers.authorization);
    if (session.ok !== true) {
      return res.status(session.status).json({ error: session.error });
    }

    // The role is safe to rely on: the session check matched it to the user's row.
    const admitted = options.admitEveryAdmin && session.user.role === "ADMIN";
    if (!admitted && refusedByStatus(res, session.orgStatus)) return;

    (req as AuthRequest).user = session.user;
    next();
  };

export const authenticate = tenantAuth({ admitEveryAdmin: false });

/**
 * For the privacy routes only. An ADMIN gets in whatever the organisation's
 * status: to finish a deletion (CAL-070), and to download or delete the data while
 * overdue, suspended or cancelled (D-033). Everyone else as by `authenticate`.
 */
export const authenticatePrivacy = tenantAuth({ admitEveryAdmin: true });

export const requireRole = (...roles: string[]) =>
  (req: Request, res: Response, next: NextFunction) => {
    const user = (req as AuthRequest).user;
    if (!user || !roles.includes(user.role)) {
      return res.status(403).json({ error: "Forbidden: Insufficient permissions" });
    }
    next();
  };

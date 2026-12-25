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
  (options: { admitDeletingAdmin: boolean }) =>
  async (req: Request, res: Response, next: NextFunction) => {
    const session = await checkTenantSession(prisma, req.headers.authorization);
    if (session.ok !== true) {
      return res.status(session.status).json({ error: session.error });
    }

    // The role is safe to rely on: the session check matched it to the user's row.
    const deletingAdmin =
      options.admitDeletingAdmin && session.deletionRequested && session.user.role === "ADMIN";
    if (!deletingAdmin && refusedByStatus(res, session.orgStatus)) return;

    (req as AuthRequest).user = session.user;
    next();
  };

export const authenticate = tenantAuth({ admitDeletingAdmin: false });

/**
 * For the privacy routes only (CAL-070). An ADMIN of an organisation that is
 * being deleted gets in whatever its status, to finish or retry the deletion.
 * Everyone else passes or is refused exactly as by `authenticate`.
 */
export const authenticatePrivacy = tenantAuth({ admitDeletingAdmin: true });

export const requireRole = (...roles: string[]) =>
  (req: Request, res: Response, next: NextFunction) => {
    const user = (req as AuthRequest).user;
    if (!user || !roles.includes(user.role)) {
      return res.status(403).json({ error: "Forbidden: Insufficient permissions" });
    }
    next();
  };

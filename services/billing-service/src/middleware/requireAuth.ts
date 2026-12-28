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

const tenantAuth =
  (options: { admitOverdueAdmin: boolean }) =>
  async (req: Request, res: Response, next: NextFunction) => {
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
      // `deletionRequested` is checked as well as the status, so that admitting
      // CANCELED one day can't admit an organisation that is being deleted.
      if (!options.admitOverdueAdmin || session.deletionRequested) {
        return res.status(402).json({
          error: "Payment required",
          status: orgStatus,
        });
      }
      // The role is safe to rely on: the session check matched it to the user's row.
      if (session.user.role !== "ADMIN") {
        return res.status(403).json({ error: "Forbidden: Insufficient permissions" });
      }
    }

    (req as AuthRequest).user = session.user;
    next();
  };

export const authenticate = tenantAuth({ admitOverdueAdmin: false });

/**
 * For the routes an overdue customer needs in order to pay, and no others
 * (CAL-071): GET /owed, POST /portal and POST /sync. An ADMIN of a PAST_DUE
 * organisation gets in. Nothing behind it may start a charge.
 *
 * GET /plan and POST /checkout use it together with `refuseOverdue`: only someone
 * whose trial is over gets in there, and pays on Stripe's own page (CAL-076).
 */
export const authenticateBilling = tenantAuth({ admitOverdueAdmin: true });

export const requireRole = (...roles: string[]) =>
  (req: Request, res: Response, next: NextFunction) => {
    const user = (req as AuthRequest).user;
    if (!user || !roles.includes(user.role)) {
      return res.status(403).json({ error: "Forbidden: Insufficient permissions" });
    }
    next();
  };

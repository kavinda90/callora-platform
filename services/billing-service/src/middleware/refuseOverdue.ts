import { Request, Response, NextFunction } from "express";
import { prisma, trialEnded } from "@callora/shared";
import type { AuthRequest } from "./requireAuth.js";

/** After the billing gate: an overdue customer pays what is owed, and must not get a second subscription. */
export async function refuseOverdue(req: Request, res: Response, next: NextFunction) {
  const org = await prisma.organization.findUnique({
    where: { id: (req as AuthRequest).user!.organizationId },
    select: { status: true, subscription: { select: { status: true, stripeSubscriptionId: true } } },
  });
  if (org?.status === "PAST_DUE" && !trialEnded(org, org.subscription)) {
    return res.status(402).json({ error: "Payment required", status: org.status });
  }
  next();
}

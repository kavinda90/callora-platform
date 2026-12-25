/**
 * Marketing campaigns can't be started until CAL-037 and CAL-127 are done
 * (CAL-126). A constant in code, not a setting, so nobody can switch them on
 * before that.
 */
import type { Request, Response, NextFunction } from "express";

export function campaignsUnavailable(_req: Request, res: Response, _next: NextFunction): void {
  res.status(409).json({
    error: "email_campaigns_unavailable",
    explanation: "Email campaigns aren't available yet.",
  });
}

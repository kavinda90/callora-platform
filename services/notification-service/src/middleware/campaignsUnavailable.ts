/** Refuses to start a marketing campaign while campaigns are off (CAL-126). */
import type { Request, Response, NextFunction } from "express";
import { EMAIL_CAMPAIGNS_ENABLED } from "../lib/marketingSwitches.js";

export function campaignsUnavailable(_req: Request, res: Response, next: NextFunction): void {
  if (EMAIL_CAMPAIGNS_ENABLED) return next();
  res.status(409).json({
    error: "email_campaigns_unavailable",
    explanation: "Email campaigns aren't available yet.",
  });
}

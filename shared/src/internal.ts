import { createHash, timingSafeEqual } from "node:crypto";
import type { NextFunction, Request, Response } from "express";

/**
 * Headers for a JSON request to another service's `/internal` routes. Read on
 * every call. The bundles refuse a request without the token once it is set.
 */
export function internalHeaders(): Record<string, string> {
  const token = process.env.INTERNAL_SERVICE_TOKEN;
  return { "Content-Type": "application/json", ...(token ? { "x-internal-token": token } : {}) };
}

const digest = (text: string) => createHash("sha256").update(text).digest();

/**
 * For `app.use("/internal", …)` in every bundle, before its services and body
 * parsers (CAL-082). Without a token set everything passes: only in development,
 * in production the bundles don't start without one (requireSigningSecrets).
 */
export function requireInternalToken(req: Request, res: Response, next: NextFunction): void {
  const token = process.env.INTERNAL_SERVICE_TOKEN;
  const got = req.headers["x-internal-token"];
  if (!token || (typeof got === "string" && timingSafeEqual(digest(got), digest(token)))) return next();
  res.status(401).json({ error: "internal auth required" });
}

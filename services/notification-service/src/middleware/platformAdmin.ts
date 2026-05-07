/**
 * Cold-email pool admin gate.
 *
 * Pool ops (registering domains, adding senders, kicking off verification)
 * are platform-operator actions, not tenant actions. Wave A guards them with
 * a shared bearer token resolved from the secrets backend
 * (`COLD_EMAIL_ADMIN_TOKEN`). Wave B will replace this with the same
 * `PLATFORM_JWT_SECRET` flow used by platform-service once admin UI lands.
 */

import type { NextFunction, Request, Response } from "express";
import { getServiceSecret } from "../config.js";

export async function requirePlatformAdmin(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  const header = req.headers.authorization;
  const headerToken = header?.startsWith("Bearer ")
    ? header.slice(7).trim()
    : undefined;
  const altToken = (req.headers["x-cold-email-admin-token"] as string | undefined) ?? undefined;
  const presented = headerToken || altToken;
  if (!presented) {
    res.status(401).json({ error: "missing_admin_token" });
    return;
  }
  let expected: string;
  try {
    expected = await getServiceSecret("COLD_EMAIL_ADMIN_TOKEN");
  } catch {
    res.status(500).json({ error: "admin_token_not_configured" });
    return;
  }
  if (!expected || presented.length !== expected.length) {
    res.status(401).json({ error: "invalid_admin_token" });
    return;
  }
  // Constant-time compare via Buffer length match + per-byte XOR accumulator.
  let mismatch = 0;
  for (let i = 0; i < expected.length; i++) {
    mismatch |= presented.charCodeAt(i) ^ expected.charCodeAt(i);
  }
  if (mismatch !== 0) {
    res.status(401).json({ error: "invalid_admin_token" });
    return;
  }
  next();
}

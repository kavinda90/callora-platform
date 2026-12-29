/**
 * Tenant-scoped audit-log writer for auth-service. Best-effort: never throws.
 * Mirrors backend/src/lib/audit.ts, restricted to TENANT_USER writes.
 */
import type { Request } from "express";
import { customerAudit, prisma, describeVendorError } from "@callora/shared";
import type { AuthRequest } from "../middleware/requireAuth.js";

export async function writeAuditLog(
  req: Request,
  action: string,
  entity?: string | null,
  entityId?: string | null,
  diff?: Record<string, unknown>
): Promise<void> {
  const tenantUser = (req as AuthRequest).user;
  if (!tenantUser) return;

  try {
    await prisma.auditLog.create({
      data: {
        ...customerAudit(tenantUser, diff && Object.keys(diff).length > 0 ? { diff } : {}),
        action,
        entity: entity ?? null,
        entityId: entityId ?? null,
      },
    });
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error("[auth-service] auditLog write failed:", describeVendorError(err));
  }
}

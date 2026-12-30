/**
 * Tenant-scoped audit-log writer for calling-service. Best-effort: never
 * throws — audit-log failures must not break the user's request.
 *
 * This is a local copy of the relevant subset of backend/src/lib/audit.ts —
 * calling-service only ever writes TENANT_USER rows so we don't need the
 * full platform-aware helper here.
 */
import type { Request } from "express";
import { customerAudit, prisma, describeVendorError } from "@callora/shared";
import type { AuthRequest } from "../middleware/requireAuth.js";

/** The row itself, for a change that must not happen without it: save both in one transaction. */
export function auditRow(
  tenantUser: NonNullable<AuthRequest["user"]>,
  action: string,
  entity?: string | null,
  entityId?: string | null,
  diff?: Record<string, unknown>
) {
  return {
    ...customerAudit(tenantUser, diff && Object.keys(diff).length > 0 ? { diff } : {}),
    action,
    entity: entity ?? null,
    entityId: entityId ?? null,
  };
}

export async function writeAuditLog(
  req: Request | Pick<AuthRequest, "user">,
  action: string,
  entity?: string | null,
  entityId?: string | null,
  diff?: Record<string, unknown>
): Promise<void> {
  const tenantUser = (req as AuthRequest).user;
  if (!tenantUser) return;
  try {
    await prisma.auditLog.create({ data: auditRow(tenantUser, action, entity, entityId, diff) });
  } catch (err) {
    // Audit failures must not break the user's request.
    // eslint-disable-next-line no-console
    console.error("[calling-service] auditLog write failed:", describeVendorError(err));
  }
}

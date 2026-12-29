/**
 * Tenant-scoped audit-log writer for calling-service. Best-effort: never
 * throws — audit-log failures must not break the user's request.
 *
 * This is a local copy of the relevant subset of backend/src/lib/audit.ts —
 * calling-service only ever writes TENANT_USER rows so we don't need the
 * full platform-aware helper here.
 */
import type { Request } from "express";
import { prisma, describeVendorError } from "@callora/shared";
import type { AuthRequest } from "../middleware/requireAuth.js";

/** The row itself, for a change that must not happen without it: save both in one transaction. */
export function auditRow(
  tenantUser: NonNullable<AuthRequest["user"]>,
  action: string,
  entity?: string | null,
  entityId?: string | null,
  diff?: Record<string, unknown>
) {
  const metadata: Record<string, unknown> = {};
  // Signed in as the customer. Which operator is in their own IMPERSONATE row.
  if ("impersonatedBy" in tenantUser) metadata.byOperator = true;
  if (diff && Object.keys(diff).length > 0) metadata.diff = diff;

  return {
    actorType: "TENANT_USER",
    actorId: tenantUser.userId,
    organizationId: tenantUser.organizationId,
    targetOrganizationId: tenantUser.organizationId,
    action,
    entity: entity ?? null,
    entityId: entityId ?? null,
    metadata: (Object.keys(metadata).length ? metadata : null) as any,
  };
}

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
    await prisma.auditLog.create({ data: auditRow(tenantUser, action, entity, entityId, diff) });
  } catch (err) {
    // Audit failures must not break the user's request.
    // eslint-disable-next-line no-console
    console.error("[calling-service] auditLog write failed:", describeVendorError(err));
  }
}

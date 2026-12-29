import { customerAudit, prisma, describeVendorError } from "@callora/shared";
import type { Request } from "express";
import type { AuthRequest } from "../middleware/requireAuth.js";

export type ActorType = "PLATFORM_USER" | "TENANT_USER" | "SYSTEM";

export async function writeAuditLog(
  req: Request,
  action: string,
  entity?: string | null,
  entityId?: string | null,
  diff?: Record<string, unknown>
): Promise<void> {
  const tenantUser = (req as AuthRequest).user;
  const details = diff && Object.keys(diff).length > 0 ? { diff } : {};
  try {
    await prisma.auditLog.create({
      data: {
        ...(tenantUser ? customerAudit(tenantUser, details) : { actorType: "SYSTEM", actorId: "system", ...("diff" in details && { metadata: details as object }) }),
        action,
        entity: entity ?? null,
        entityId: entityId ?? null,
      },
    });
  } catch (err) {
    // Audit must never break the user's request.
    console.error("[notification-service] auditLog write failed:", describeVendorError(err));
  }
}

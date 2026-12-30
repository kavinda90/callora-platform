import type { Request } from "express";
import { customerAudit, describeVendorError, prisma } from "@callora/shared";
import type { AuthRequest } from "../middleware/requireAuth.js";

/** A row in the customer's audit log (CAL-308). Never throws: the change itself has been made. */
export async function writeAuditLog(req: Request, action: string, entity: string, entityId: string, diff?: Record<string, unknown>): Promise<void> {
  const { user } = req as AuthRequest;
  if (!user) return;
  try {
    await prisma.auditLog.create({ data: { ...customerAudit(user, diff && { diff }), action, entity, entityId } });
  } catch (err) {
    console.error("[campaign-service] auditLog write failed:", describeVendorError(err));
  }
}

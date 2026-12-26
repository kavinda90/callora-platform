import { prisma } from "@callora/shared";

type ActorType = "PLATFORM" | "TENANT" | "SYSTEM";

type AuditParams = {
  actorType: ActorType;
  actorId: string;
  organizationId?: string | null;
  action: string;
  target?: string;
  metadata?: Record<string, unknown>;
};

/** Throws if it can't be written. In a transaction, the change is undone with it. */
export async function writeAuditOrThrow(db: Pick<typeof prisma, "auditLog">, params: AuditParams) {
  await db.auditLog.create({
    data: {
      actorType: params.actorType,
      actorId: params.actorId,
      organizationId: params.organizationId ?? null,
      action: params.action,
      target: params.target,
      metadata: params.metadata as any,
    },
  });
}

export async function writeAudit(params: AuditParams) {
  try {
    await writeAuditOrThrow(prisma, params);
  } catch (err) {
    console.error("auditLog write failed:", (err as Error)?.name, (err as { code?: string })?.code);
  }
}

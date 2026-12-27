import { prisma } from "@callora/shared";

type ActorType = "PLATFORM" | "TENANT" | "SYSTEM";

export type AuditParams = {
  actorType: ActorType;
  actorId: string;
  organizationId?: string | null;
  action: string;
  target?: string;
  metadata?: Record<string, unknown>;
};

/** Throws if it can't be written. In a transaction, the change is undone with it. */
export async function writeAuditOrThrow(db: Pick<typeof prisma, "auditLog">, params: AuditParams) {
  return db.auditLog.create({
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

/**
 * For an action outside the database, which can't be undone with its record. Writes
 * the row first, and throws if it can't, before anything is done. The function it
 * returns adds how the action ended; a row without that means we don't know.
 */
export async function auditBefore(params: AuditParams): Promise<(outcome: Record<string, unknown>) => Promise<void>> {
  const row = await writeAuditOrThrow(prisma, params);
  return async (outcome) => {
    try {
      await prisma.auditLog.update({ where: { id: row.id }, data: { metadata: { ...params.metadata, ...outcome } as any } });
    } catch (err) {
      console.error("auditLog outcome not saved:", (err as Error)?.name, (err as { code?: string })?.code);
    }
  };
}

export async function writeAudit(params: AuditParams) {
  try {
    await writeAuditOrThrow(prisma, params);
  } catch (err) {
    console.error("auditLog write failed:", (err as Error)?.name, (err as { code?: string })?.code);
  }
}

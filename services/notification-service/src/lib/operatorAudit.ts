/** Audit rows for what an operator changes on sender domains and mailboxes (CAL-148). */
import { type Prisma, prisma, logger } from "@callora/shared";

type Db = Pick<typeof prisma, "auditLog">;

interface OperatorChange {
  action: string;
  entity: "ColdEmailDomain" | "ColdEmailSender";
  entityId: string;
  /** null for the shared pool. */
  organizationId: string | null;
  metadata: Record<string, unknown>;
}

export async function auditOperator(db: Db, change: OperatorChange): Promise<void> {
  const { organizationId, metadata, ...rest } = change;
  await db.auditLog.create({
    data: {
      ...rest,
      actorType: "PLATFORM_USER",
      actorId: "cold-email-admin", // The shared token names nobody.
      organizationId,
      targetOrganizationId: organizationId,
      metadata: metadata as Prisma.InputJsonValue,
    },
  });
}

/** For a change that is already saved: a failed row is logged and undoes nothing. */
export async function auditSavedChange(change: OperatorChange): Promise<void> {
  try {
    await auditOperator(prisma, change);
  } catch (err) {
    logger.error(
      { entityId: change.entityId, action: change.action, err: (err as Error)?.name },
      "[operator-audit] audit write failed",
    );
  }
}

/** Old and new value of what differs. Text, such as notes or an address, is only named. */
export function changedFields(before: object, given: object): Record<string, unknown> {
  const old = before as Record<string, unknown>;
  const plain = (v: unknown) => (v instanceof Date ? v.toISOString() : (v ?? null));
  const changes: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(given)) {
    if (value === undefined) continue;
    const from = plain(old[key]);
    const to = plain(value);
    if (from === to) continue;
    const text = [old[key], value].some((v) => typeof v === "string");
    changes[key] = text ? "changed" : { from, to };
  }
  return changes;
}

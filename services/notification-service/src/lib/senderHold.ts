/**
 * CAL-151 — a mailbox that an operator paused stays paused until an operator
 * switches it on. Who paused it is in the audit log, written with the pause.
 */
import { prisma } from "@callora/shared";

type Tx = Parameters<Parameters<typeof prisma.$transaction>[0]>[0];
type SenderData = Parameters<typeof prisma.coldEmailSender.update>[0]["data"];

const PAUSED = "COLD_SENDER_PAUSED_BY_OPERATOR";
const RESUMED = "COLD_SENDER_RESUMED_BY_OPERATOR";

export const SENDER_HELD = {
  error: "sender_paused_by_callora",
  explanation: "Callora paused this mailbox. Contact us to switch it on again.",
};

/** One change of a mailbox's status at a time. */
const lock = (tx: Tx, id: string) =>
  tx.$queryRaw`SELECT 1 FROM "ColdEmailSender" WHERE "id" = ${id} FOR UPDATE`;

async function heldByOperator(tx: Tx, id: string): Promise<boolean> {
  const last = await tx.auditLog.findFirst({
    where: { entity: "ColdEmailSender", entityId: id, action: { in: [PAUSED, RESUMED] } },
    orderBy: { createdAt: "desc" },
    select: { action: true },
  });
  return last?.action === PAUSED;
}

/** Null, with nothing written, if an operator paused it and the customer would switch it on. */
export async function patchOwnSender(id: string, data: SenderData & { status?: string }) {
  return prisma.$transaction(async (tx: Tx) => {
    await lock(tx, id);
    if (data.status === "ACTIVE" && (await heldByOperator(tx, id))) return null;
    return tx.coldEmailSender.update({ where: { id }, data });
  });
}

/** For a customer's delete: a new mailbox with the same address would be active. */
export const senderHeld = (id: string) => heldByOperator(prisma, id);

/** Null if there is no such mailbox. */
export async function patchSenderAsOperator(id: string, data: SenderData & { status?: string }) {
  return prisma.$transaction(async (tx: Tx) => {
    await lock(tx, id);
    const sender = await tx.coldEmailSender.findUnique({
      where: { id },
      select: { status: true, domain: { select: { organizationId: true } } },
    });
    if (!sender) return null;
    if (data.status) {
      const { organizationId } = sender.domain;
      await tx.auditLog.create({
        data: {
          actorType: "PLATFORM_USER",
          actorId: "cold-email-admin", // The shared token names nobody.
          organizationId,
          targetOrganizationId: organizationId,
          action: data.status === "PAUSED" ? PAUSED : RESUMED,
          entity: "ColdEmailSender",
          entityId: id,
          metadata: { from: sender.status, to: data.status },
        },
      });
    }
    return tx.coldEmailSender.update({ where: { id }, data });
  });
}

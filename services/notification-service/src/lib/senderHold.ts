/**
 * Pausing and deleting a mailbox.
 *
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

const SENDER_HAS_SENT = {
  error: "sender_has_sent",
  explanation: "This mailbox has sent email, so it can't be deleted. Pause it instead.",
};

/** One change of a mailbox at a time. Waits for an email that is being written, too. */
const lock = (tx: Tx, id: string) =>
  tx.$queryRaw`SELECT 1 FROM "ColdEmailSender" WHERE "id" = ${id} FOR UPDATE`;

export async function heldByOperator(tx: Tx, id: string): Promise<boolean> {
  const last = await tx.auditLog.findFirst({
    where: { entity: "ColdEmailSender", entityId: id, action: { in: [PAUSED, RESUMED] } },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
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

/**
 * Null, or why nothing was deleted. One that has sent stays: later bounces and
 * complaints about its emails couldn't be counted for its domain any more (CAL-150).
 * A customer can't delete one that is held: a new one with its address would be active.
 */
export async function deleteSender(id: string, by: "customer" | "operator") {
  return prisma.$transaction(async (tx: Tx) => {
    await lock(tx, id);
    if (by === "customer" && (await heldByOperator(tx, id))) return SENDER_HELD;
    const { count } = await tx.coldEmailSender.deleteMany({ where: { id, sends: { none: {} } } });
    return count ? null : SENDER_HAS_SENT;
  });
}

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

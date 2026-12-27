import { prisma } from "@callora/shared";

/**
 * True if this person has had no email of the sequence: the first one carries no
 * tracking pixel and has stricter rules for links. The step's number doesn't say
 * it, because the steps before may have been deleted or skipped (CAL-219).
 */
export async function isFirstEmail(organizationId: string, recipientId: string): Promise<boolean> {
  const earlier = await prisma.coldSend.findFirst({
    where: { organizationId, recipientId, status: { notIn: ["SKIPPED", "FAILED"] } },
    select: { id: true },
  });
  return earlier === null;
}

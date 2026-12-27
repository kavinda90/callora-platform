import { prisma } from "@callora/shared";

/** Stops for one person's own data, with no email sent in between, that pause the sequence. */
const MAX_STOPS = 5;

/**
 * True if the sequence's last emails were all stopped by the spam check: then the
 * words are in everybody's data, and one by one it would stop everyone (CAL-222).
 * Counted from `since`, the sequence's `updatedAt`: a resume starts again.
 */
export async function onlySpamStops(organizationId: string, sequenceId: string, since: Date): Promise<boolean> {
  const last: Array<{ status: string }> = await prisma.coldSend.findMany({
    where: {
      organizationId,
      sequenceId,
      createdAt: { gte: since },
      OR: [{ status: { notIn: ["QUEUED", "SKIPPED"] } }, { status: "SKIPPED", skipReason: { startsWith: "spam_lint:" } }],
    },
    orderBy: { createdAt: "desc" },
    take: MAX_STOPS,
    select: { status: true },
  });
  return last.length === MAX_STOPS && last.every((s) => s.status === "SKIPPED");
}

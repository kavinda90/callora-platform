import { prisma, logger, describeVendorError } from "@callora/shared";
import { deleteCall, isAboutThisCall } from "./vapiClient.js";

/** An hour's work, one request after the other. The rest follows in the next hours. */
const BATCH = 300;
/** Longer than a call and the reading of a lost result take. */
const SETTLED_AFTER_MS = 60 * 60_000;
const DAY_MS = 24 * 60 * 60_000;

/**
 * Deletes at Vapi the calls of customers whose data has been erased here (D-033):
 * transcripts, recordings and numbers. Our row loses Vapi's id once Vapi has
 * confirmed, so whatever still has one is asked for again.
 */
export async function eraseCallsAtVapi(now = Date.now()): Promise<{ erased: number }> {
  const rows: { id: string; vapiCallId: string | null }[] = await prisma.callLog.findMany({
    where: {
      vapiCallId: { not: null },
      NOT: { vapiCallId: { startsWith: "sandbox_" } },
      // Written by the erase: a deletion that is only asked for can be called off.
      transcript: "[REDACTED]",
      lead: { organization: { gdprDeletedAt: { not: null } } },
      createdAt: { lte: new Date(now - SETTLED_AFTER_MS) },
      // One without a result may still get its cost and an opt-out (workers/lostReports.ts).
      OR: [{ status: { notIn: ["IN_PROGRESS", "UNKNOWN"] } }, { createdAt: { lte: new Date(now - 2 * DAY_MS) } }],
    },
    select: { id: true, vapiCallId: true },
    orderBy: { createdAt: "asc" },
    take: BATCH,
  });

  let erased = 0;
  let refused = 0;
  for (const { id, vapiCallId } of rows) {
    if (!vapiCallId) continue;
    try {
      await deleteCall(vapiCallId);
    } catch (err: unknown) {
      // Vapi is down or refuses our key: the next hour tries again.
      if (!isAboutThisCall(err)) throw err;
      refused++;
      logger.error({ callLogId: id, ...describeVendorError(err) }, "[deletedCalls] Vapi refused to delete a call");
      continue;
    }
    await prisma.callLog.updateMany({ where: { id, vapiCallId }, data: { vapiCallId: null } });
    erased++;
  }
  // Fails the job, so that somebody looks.
  if (refused) throw new Error(`Vapi refused to delete ${refused} of ${rows.length} calls`);
  return { erased };
}

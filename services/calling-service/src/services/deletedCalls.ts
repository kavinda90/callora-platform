import { rawPrisma, logger, describeVendorError, stopping } from "@callora/shared";
import { CircuitOpenError } from "../lib/circuitBreaker.js";
import { deleteCall, isAboutThisCall } from "./vapiClient.js";

/** An hour's work at most, one request after the other. The rest follows in the next hours. */
const BATCH = 300;
/** Number setups wait in the same queue. */
const ROUND_MS = 2 * 60_000;
/** Vapi also answers 503 when it can't delete one call. So many in a row are an outage. */
const OUTAGE = 3;
/** From this many on, "no such call" for all of them is more likely our key than the calls. */
const SUSPICIOUS = 10;
/** Longer than a call and the reading of a lost result take. */
const SETTLED_AFTER_MS = 60 * 60_000;
const DAY_MS = 24 * 60 * 60_000;

/** When a call that wasn't deleted may be asked for again, so that it can't hold up the rest. Exported for the tests. */
export const askAfter = new Map<string, number>();

/**
 * Deletes at Vapi the calls of customers whose data has been erased here (D-033):
 * transcripts, recordings and numbers. Our row loses Vapi's id once Vapi has
 * confirmed, so whatever still has one is asked for again.
 */
export async function eraseCallsAtVapi(now = Date.now()): Promise<{ erased: number }> {
  for (const [id, at] of askAfter) if (at <= now) askAfter.delete(id);

  // Written with the erase: a deletion that is only asked for can be called off.
  const deletions: { organizationId: string | null; createdAt: Date }[] = await rawPrisma.auditLog.findMany({
    where: { action: "GDPR_DELETE", organizationId: { not: null } },
    select: { organizationId: true, createdAt: true },
  });
  const marked: { id: string; gdprDeletedAt: Date | null }[] = await rawPrisma.organization.findMany({
    where: { id: { in: deletions.flatMap((d) => d.organizationId ?? []) }, gdprDeletedAt: { not: null } },
    select: { id: true, gdprDeletedAt: true },
  });
  // An older record belongs to a deletion that was called off.
  const erasedOrgs = marked
    .filter((o) => deletions.some((d) => d.organizationId === o.id && o.gdprDeletedAt && d.createdAt >= o.gdprDeletedAt))
    .map((o) => o.id);
  // Raw: a soft-deleted row counts too.
  const rows: { id: string; vapiCallId: string | null }[] = await rawPrisma.callLog.findMany({
    where: {
      id: { notIn: [...askAfter.keys()] },
      vapiCallId: { not: null },
      NOT: { vapiCallId: { startsWith: "sandbox_" } },
      transcript: "[REDACTED]",
      lead: { organizationId: { in: erasedOrgs }, organization: { gdprDeletedAt: { not: null } } },
      createdAt: { lte: new Date(now - SETTLED_AFTER_MS) },
      // One without a result may still get its cost and an opt-out (workers/lostReports.ts).
      OR: [{ status: { notIn: ["IN_PROGRESS", "UNKNOWN"] } }, { createdAt: { lte: new Date(now - 2 * DAY_MS) } }],
    },
    select: { id: true, vapiCallId: true },
    orderBy: { createdAt: "asc" },
    take: BATCH,
  });

  const forget = (id: string, vapiCallId: string) =>
    rawPrisma.callLog.updateMany({ where: { id, vapiCallId }, data: { vapiCallId: null } });
  const until = Date.now() + ROUND_MS;
  const unknown: { id: string; vapiCallId: string }[] = [];
  let deleted = 0;
  let refused = 0;
  let inARow = 0;
  let outage: unknown = null;
  for (const { id, vapiCallId } of rows) {
    if (stopping.aborted || Date.now() > until) break;
    if (!vapiCallId) continue;
    try {
      if ((await deleteCall(vapiCallId)) === "unknown") {
        unknown.push({ id, vapiCallId });
      } else {
        await forget(id, vapiCallId);
        deleted++;
      }
      inARow = 0;
    } catch (err: unknown) {
      // Not asked for at all.
      if (err instanceof CircuitOpenError) {
        outage = err;
        break;
      }
      askAfter.set(id, now + DAY_MS);
      refused++;
      logger.error({ callLogId: id, ...describeVendorError(err) }, "[deletedCalls] a call was not deleted at Vapi");
      inARow = isAboutThisCall(err) ? 0 : inARow + 1;
      if (inARow >= OUTAGE) {
        outage = err;
        break;
      }
    }
  }

  if (!deleted && unknown.length >= SUSPICIOUS) {
    // A key of another account, say. The ids stay: nothing else names these calls.
    throw new Error(`Vapi knows none of ${unknown.length} calls to delete`);
  }
  for (const { id, vapiCallId } of unknown) {
    await forget(id, vapiCallId);
    // The last trace of the id, in case it was our key after all.
    logger.warn({ callLogId: id, vapiCallId }, "[deletedCalls] Vapi no longer had this call");
  }
  if (outage) throw outage;
  // Fails the job, so that somebody looks.
  if (refused) throw new Error(`Vapi did not delete ${refused} of ${rows.length} calls`);
  return { erased: deleted + unknown.length };
}

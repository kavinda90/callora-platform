/**
 * CAL-210 — every 5 minutes: a call still open 15 minutes after its start is read
 * from Vapi, and its result is saved as the report would have saved it.
 *
 * A plain timer, like campaign-service's sweep: a BullMQ repeat job would vanish
 * with Redis.
 */
import { logger, prisma, reportError, stopping, trackWorker } from "@callora/shared";
import { CircuitOpenError } from "../lib/circuitBreaker.js";
import { VapiService } from "../services/vapi.js";
import { VapiError } from "../services/vapiClient.js";
import { LOST_AFTER_MS, saveLostResult } from "../services/callResult.js";

const INTERVAL_MS = 5 * 60_000;
const BATCH = 100;
const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;
/** Vapi's answers that are about this call. Any other failure says nothing about it. */
const NO_SUCH_CALL = [400, 404, 410, 422];

/** When a call may be asked for again, by call log. Exported for the tests. */
export const askAfter = new Map<string, number>();

const report = (err: unknown) => reportError("job", "calling-service", err);

/** Name and code only: an error's text can quote a number or a transcript. */
function warn(what: string, callLogId: string, err: unknown): void {
  const { name, code } = (err ?? {}) as { name?: unknown; code?: unknown };
  logger.warn({ callLogId, errorName: name, code }, `[lostReports] ${what}`);
}

/** One round, for every organisation, closed and blocked ones included: opt-outs count. */
export async function readLostCalls(): Promise<void> {
  const now = Date.now();
  for (const [id, at] of askAfter) if (at <= now) askAfter.delete(id);

  const logs = await prisma.callLog.findMany({
    where: {
      id: { notIn: [...askAfter.keys()] },
      status: "IN_PROGRESS",
      vapiCallId: { not: null },
      // Vapi doesn't know sandbox calls (CAL-093).
      NOT: { vapiCallId: { startsWith: "sandbox_" } },
      createdAt: { lte: new Date(now - LOST_AFTER_MS) },
    },
    select: { id: true, vapiCallId: true, createdAt: true },
    orderBy: { createdAt: "desc" },
    take: BATCH,
  });

  const vapi = new VapiService();
  let read = 0;
  let saved = 0;
  let givenUp = 0;
  // One after the other: no burst of requests.
  for (const { id, vapiCallId, createdAt } of logs) {
    if (stopping.aborted) break;
    if (!vapiCallId) continue;
    const old = now - createdAt.getTime() >= DAY_MS;
    // Before asking, so that one bad call can't hold up the rest.
    askAfter.set(id, now + (old ? DAY_MS : HOUR_MS));

    let result: Awaited<ReturnType<typeof vapi.fetchCallStatus>>;
    try {
      result = await vapi.fetchCallStatus(vapiCallId);
      read++;
    } catch (err: unknown) {
      if (err instanceof VapiError && err.httpStatus !== undefined && NO_SUCH_CALL.includes(err.httpStatus)) {
        if (!old) continue;
        try {
          const { count } = await prisma.callLog.updateMany({
            where: { id, status: "IN_PROGRESS" },
            data: { status: "UNKNOWN" },
          });
          givenUp += count;
        } catch (failure: unknown) {
          warn("giving up failed", id, failure);
          report(failure);
        }
        continue;
      }
      // An outage, our key or our limit: nothing is given up.
      // With the breaker open this call wasn't asked for at all.
      if (err instanceof CircuitOpenError) askAfter.delete(id);
      warn("reading failed, round ended", id, err);
      report(err);
      break;
    }

    try {
      const outcome = await saveLostResult({ vapiCallId, createdAt }, result, { timer: true });
      if (outcome === "saved") saved++;
      // Just ended: look again next round.
      if (outcome === "recent") askAfter.delete(id);
    } catch (err: unknown) {
      warn("saving failed", id, err);
      report(err);
    }
  }

  if (givenUp) report(Object.assign(new Error("calls given up"), { name: "LostCallsGivenUpError" }));
  logger.info({ read, saved, givenUp }, "[lostReports] round done");
}

export function startLostReports(): void {
  let busy = false;
  let current: Promise<unknown> = Promise.resolve();
  const timer = setInterval(() => {
    if (busy || stopping.aborted) return;
    busy = true;
    current = readLostCalls()
      .catch(report)
      .finally(() => (busy = false));
  }, INTERVAL_MS);
  timer.unref();
  stopping.addEventListener("abort", () => clearInterval(timer), { once: true });
  // A shutdown waits for the call being saved.
  trackWorker({ close: () => current });
}

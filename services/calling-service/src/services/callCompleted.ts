import { callQueue } from "../lib/queue.js";
import { within } from "../lib/within.js";
import { describeVendorError } from "@callora/shared";

/**
 * Enqueues the follow-up work of an ended call (Gemini qualification, lead status
 * flip, qualified-lead email). campaign-service consumes "callCompleted" jobs off
 * the shared "campaign-calls" BullMQ queue.
 */
export async function queueCallCompleted(vapiCallId: string, callLogId: string, leadId: string): Promise<void> {
  // With Redis away the job is queued once it is back; the caller isn't kept waiting.
  await within(
    callQueue.add(
      "callCompleted",
      { vapiCallId, callLogId, leadId },
      {
        jobId: `callCompleted-${vapiCallId}`,
        attempts: 3,
        backoff: { type: "exponential", delay: 60_000 },
      },
    ),
    3_000,
  ).catch((err: unknown) => {
    console.error(`[calling-service] callCompleted not queued for ${vapiCallId}:`, describeVendorError(err));
  });
}

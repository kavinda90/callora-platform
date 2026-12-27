/**
 * CAL-210 — one result of a call, however it arrives: Vapi's end-of-call report,
 * the demo page's read, or the timer for lost reports. The same result may
 * arrive more than once, also at the same moment.
 */
import { prisma, isOrgClosed, internalHeaders } from "@callora/shared";
import { callOutcome } from "../lib/callOutcome.js";
import type { VapiResult } from "../lib/vapiEvent.js";
import { VapiService } from "./vapi.js";
import { queueCallCompleted } from "./callCompleted.js";
import { attributePromptOutcome } from "./promptResolver.js";
import { indexCallTranscript } from "./transcriptRag.js";
import { rollupTalkRatio, saveFinalOptOut } from "./callSignals.js";

/** A call open this long after its start has lost its report. */
export const LOST_AFTER_MS = 15 * 60_000;
/** A result found later than this after the call's start is only saved: no job, note or index. */
const FOLLOW_UP_WITHIN_MS = 24 * 60 * 60_000;
/**
 * Until the owner has decided (CAL-210, question 1), what the timer finds is only
 * saved, at any age. `true` gives it the 24-hour rule of the report and the demo page.
 */
const TIMER_FOLLOWS_UP: boolean = false;
/** After a call's end, the timer leaves the report this long to arrive first. */
const REPORT_GRACE_MS = 5 * 60_000;

interface Source {
  /** True for Vapi's report. */
  report: boolean;
  /** True for the timer for lost reports. */
  timer?: boolean;
}

const optOutOf = (vapiCallId: string, result: VapiResult) => ({
  vapiCallId,
  transcript: result.transcript,
  summary: result.summary,
  eventPhone: result.customerNumber,
  voicemail: result.status === "VOICEMAIL",
});

/** Puts a call log back as it was before the claim. False if that failed. */
async function reopen(
  before: { id: string; status: string; transcript: string | null; summary: string | null },
  status: string,
): Promise<boolean> {
  try {
    const { count } = await prisma.callLog.updateMany({
      where: { id: before.id, status },
      data: { status: before.status, transcript: before.transcript, summary: before.summary },
    });
    return count === 1;
  } catch {
    return false;
  }
}

/**
 * Saves a result and does what follows from it. Throws where the report should be
 * sent again. The organisation is the one of the call's own lead.
 */
export async function saveCallResult(
  vapiCallId: string,
  result: VapiResult,
  { report, timer = false }: Source,
): Promise<"unknown_call" | "done"> {
  const { status, transcript, summary } = result;

  // First of all, also for voicemail, a demo, an unknown call and a closed
  // organisation: such a person must not become due again (CAL-096).
  await saveFinalOptOut(optOutOf(vapiCallId, result));

  const existing = await prisma.callLog.findUnique({ where: { vapiCallId } });
  if (!existing) return "unknown_call";

  const owner = await prisma.lead.findUnique({
    where: { id: existing.leadId },
    select: { organizationId: true, campaign: { select: { name: true } } },
  });
  const closed = !!owner && (await isOrgClosed(owner.organizationId));

  // Before the write below, which removes the outreach tag from the summary: if
  // this fails, the report is sent again and nothing is lost.
  const booking = !closed && owner
    ? await prisma.calendarBooking.findFirst({
        where: { organizationId: owner.organizationId, bookedByCallId: vapiCallId, status: { not: "CANCELED" } },
        select: { id: true },
      })
    : null;
  const outcome = callOutcome({ status, summary, transcript, booked: !!booking });

  // Set, never added. What has no value stays as it is. For an organisation that
  // is being deleted: what the call cost and nothing that was said (CAL-070).
  const data = {
    status,
    duration: result.durationSeconds ?? undefined,
    cost: result.cost,
    costBreakdown: result.costBreakdown,
    vapiCostCents: result.vapiCostCents ?? undefined,
    geminiTokensIn: result.geminiTokensIn ?? undefined,
    geminiTokensOut: result.geminiTokensOut ?? undefined,
    ...(!closed && { transcript: transcript ?? undefined, summary: summary ?? undefined }),
  };

  // The claim: of all who bring this result, one finds the call still open.
  const { count } = await prisma.callLog.updateMany({
    where: { id: existing.id, status: { in: ["IN_PROGRESS", "UNKNOWN"] } },
    data,
  });
  const first = count === 1;
  if (!first) {
    if (!report) return "done";
    // A report can be fuller than what was read before it.
    await prisma.callLog.update({ where: { vapiCallId }, data });
  }
  if (closed) return "done";

  const followUps =
    (!timer || TIMER_FOLLOWS_UP) && Date.now() - existing.createdAt.getTime() <= FOLLOW_UP_WITHIN_MS;

  // Deleted since the check above: the erase may already have passed this row (CAL-106).
  if (owner) {
    let closedNow: boolean;
    try {
      closedNow = await isOrgClosed(owner.organizationId);
    } catch (err) {
      // Whether the words may stay isn't known, so the save is undone: the call is
      // open again, for the report sent again or the timer.
      if (first && (await reopen(existing, status))) throw err;
      // The job checks the mark itself, and nothing would queue it later.
      if (followUps) await queueCallCompleted(vapiCallId, existing.id, existing.leadId);
      throw err;
    }
    if (closedNow) {
      await prisma.callLog.update({
        where: { vapiCallId },
        data: { transcript: "[REDACTED]", summary: "[REDACTED]" },
      });
      return "done";
    }
  }

  // A demo gets the follow-up job only, which qualifies it once: no push,
  // embedding, prompt result or outreach (CAL-093, CAL-208).
  if (owner?.campaign?.name === "__DEMO__") {
    if (followUps) await queueCallCompleted(vapiCallId, existing.id, existing.leadId);
    return "done";
  }

  // Wave G1 — push the call summary to GHL as a contact note +
  // status field bump if the org has an ACTIVE GhlConnection.
  // Fire-and-forget; crm-service handles the dedupe + idempotency.
  if (first && followUps) {
    prisma.lead
      .findUnique({ where: { id: existing.leadId }, select: { organizationId: true } })
      .then((leadRow: { organizationId: string } | null) => {
        if (!leadRow) return;
        const CRM_URL = process.env.CRM_SERVICE_URL || "http://crm-service:4005";
        return fetch(`${CRM_URL}/internal/ghl/push/call-log`, {
          method: "POST",
          headers: internalHeaders(),
          body: JSON.stringify({
            organizationId: leadRow.organizationId,
            callLogId: existing.id,
          }),
        });
      })
      .catch((err: unknown) => console.warn("[ghl push] call-log failed:", (err as Error).message));
  }

  // Wave F6 — post-call talk-ratio alert (AI over-talking detector).
  if (first && transcript) {
    rollupTalkRatio(existing.id, transcript)
      .catch((err) => console.warn("[callSignals] rollup failed:", (err as Error).message));
  }

  // Wave F4 — index the transcript for RAG retrieval. Fire-and-forget;
  // failures don't block the callCompleted job. Re-runnable: indexCallTranscript
  // wipes prior chunks for the same callLogId before inserting.
  if (first && followUps && transcript) {
    indexCallTranscript(existing.id).catch((err) => {
      console.warn("[transcriptRag] index failed:", (err as Error).message);
    });
  }

  // Wave F3 — attribute outcome to the PromptVariant used for this call.
  // Uses heuristics for now (qualified/booked); campaign-service's
  // Gemini classifier later overwrites with a more accurate signal via
  // the same row (re-attribution is idempotent because attributePromptOutcome
  // no-ops when outcome != PENDING).
  try {
    await attributePromptOutcome({
      vapiCallId,
      status,
      qualified: outcome === "BOOKED" || outcome === "INTERESTED",
      booked: outcome === "BOOKED",
      rejected: outcome === "NOT_INTERESTED",
    });
  } catch (err) {
    console.warn("[promptOutcome] attribution failed:", (err as Error).message);
  }

  if (followUps) await queueCallCompleted(vapiCallId, existing.id, existing.leadId);

  // Wave D — outreach orchestrator callback. The /internal/outreach-call
  // entrypoint stamps the recipient id into CallLog.summary as
  // "__outreach_recipient__:<id>"; if present, POST the disposition back
  // to notification-service so the multi-channel state machine advances.
  // At any age: it can only stop the sequence or mark it booked.
  const tag = (existing.summary || "").match(/__outreach_recipient__:([a-z0-9_-]+)/i);
  if (tag?.[1]) {
    const recipientId = tag[1];
    const NOTIF_URL =
      process.env.NOTIFICATION_SERVICE_URL ||
      "http://notification-service:4008";
    fetch(`${NOTIF_URL}/internal/outreach/call-result`, {
      method: "POST",
      headers: internalHeaders(),
      body: JSON.stringify({
        outreachRecipientId: recipientId,
        callLogId: existing.id,
        disposition: outcome,
        summary: summary?.slice(0, 500) ?? undefined,
      }),
    }).catch((err) =>
      console.error(
        `[calling-service] outreach result post failed for ${recipientId}:`,
        err?.message,
      ),
    );
  }

  return "done";
}

export interface LostCall {
  vapiCallId: string;
  createdAt: Date;
}

/**
 * Saves what was read from Vapi about an open call.
 *   running  not ended (nothing read)
 *   empty    ended, with nothing yet to save as its result
 *   recent   just ended: the report may still be on its way (timer only)
 *   saved    the call log may have changed
 * In all but `running`, an opt-out in it is saved.
 */
export async function saveLostResult(
  log: LostCall,
  result: VapiResult | null,
  { timer = false }: { timer?: boolean } = {},
): Promise<"running" | "empty" | "recent" | "saved"> {
  if (!result) return "running";

  // A busy or failed call never gets a transcript, so this waits 15 minutes only.
  // Before that, the job would run on nothing, and its id would block the report's.
  const empty =
    result.status === "COMPLETED" && !result.transcript && Date.now() - log.createdAt.getTime() < LOST_AFTER_MS;
  // A call can be longer than 15 minutes. Saving it the moment it ends would
  // take the report's place, and with it the note in the customer's CRM.
  const recent = timer && result.endedAt !== null && Date.now() - result.endedAt < REPORT_GRACE_MS;
  if (empty || recent) {
    await saveFinalOptOut(optOutOf(log.vapiCallId, result));
    return empty ? "empty" : "recent";
  }
  await saveCallResult(log.vapiCallId, result, { report: false, timer });
  return "saved";
}

/** For the demo page: reads an open call from Vapi, then saves it. */
export async function fetchLostResult(log: LostCall) {
  return saveLostResult(log, await new VapiService().fetchCallStatus(log.vapiCallId));
}

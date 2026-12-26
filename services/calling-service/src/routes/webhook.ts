import express, { Request, Response } from "express";
import { callOutcome } from "../lib/callOutcome.js";
import crypto from "crypto";
import { prisma, isOrgClosed, internalHeaders } from "@callora/shared";
import { requireEnv } from "../lib/env.js";
import { within } from "../lib/within.js";
import { signedBody } from "../lib/webhookBody.js";
import { callSeconds, controlUrl, eventType } from "../lib/vapiEvent.js";
import { callQueue } from "../lib/queue.js";
import {
  handleCheckAvailability,
  handleBookMeeting,
  handleLookupPricing,
  handleSendFollowup,
  handleEscalate,
  handleLogFact,
  handleFindSimilarCalls,
} from "../services/callTools.js";
import { attributePromptOutcome } from "../services/promptResolver.js";
import { indexCallTranscript } from "../services/transcriptRag.js";
import { handleTranscriptTurn, rollupTalkRatio, saveFinalOptOut } from "../services/callSignals.js";
import { adoptVendorCall } from "../services/callClaim.js";

const router = express.Router();

const WEBHOOK_SECRET = requireEnv("VAPI_WEBHOOK_SECRET");

function verifySignature(rawBody: Buffer, signatureHeader: string): boolean {
  const expected = crypto
    .createHmac("sha256", WEBHOOK_SECRET!)
    .update(rawBody)
    .digest("hex");
  const provided = signatureHeader.startsWith("sha256=")
    ? signatureHeader.slice(7)
    : signatureHeader;
  const a = Buffer.from(expected, "hex");
  const b = Buffer.from(provided, "hex");
  if (a.length !== b.length) return false;
  try {
    return crypto.timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

/**
 * POST /api/vapi/webhook
 * Public endpoint — Vapi calls this from outside the cluster.
 * Verifies HMAC-SHA256 signature against raw body. Idempotent via
 * CallLog.vapiCallId @unique upsert.
 */
router.post(
  "/webhook",
  signedBody("x-vapi-signature", verifySignature),
  async (req: Request, res: Response) => {
    // Read and verified by signedBody.
    const rawBody = req.body as Buffer;

    let event: any;
    try {
      const parsed = JSON.parse(rawBody.toString("utf8"));
      event = parsed?.message ?? parsed;
    } catch {
      return res.status(400).json({ error: "Invalid JSON" });
    }

    const type = eventType(event);
    const number: unknown = event?.customer?.number ?? event?.call?.customer?.number;
    const eventPhone =
      typeof number === "string" && /^\+\d{8,15}$/.test(number) ? number : undefined;

    // CAL-081 — a call whose answer we lost: its `name` is our attempt id. Before
    // everything else, so that its transcript (an opt-out included) and tool
    // calls find a call log.
    const namedCallId: unknown = event?.call?.id || event?.callId;
    const attemptName: unknown = event?.call?.name;
    if (typeof namedCallId === "string" && typeof attemptName === "string") {
      try {
        await adoptVendorCall(attemptName, namedCallId);
      } catch (err) {
        console.error("[Vapi webhook] attempt not matched:", (err as { code?: unknown }).code);
        // The end of a call is worth a redelivery; a live turn must not wait.
        const live = /^(transcript|transcript-update|function-call|tool-calls)$/.test(type);
        if (!live) return res.status(500).json({ error: "webhook processing failed" });
      }
    }

    // ---------------------------------------------------------------
    // Wave F2 — server tool dispatch.
    // Vapi sends `type: "function-call"` (or "tool-calls") events when the
    // assistant invokes a tool we registered in createCall.tools. Respond
    // with the tool result inline so Vapi feeds it back into the LLM.
    // ---------------------------------------------------------------
    // Wave F6 — real-time transcript event handler. Vapi sends one event
    // per transcribed turn; we pattern-match for hard-stops/objections/
    // sentiment and may end the call mid-flight.
    if (type === "transcript" || type === "transcript-update") {
      // Half a sentence; the whole one follows.
      if (event?.transcriptType === "partial") return res.status(200).json({ ok: true, ignored: "partial" });
      const vapiCallId: string | undefined = event?.call?.id || event?.callId;
      if (!vapiCallId) return res.status(200).json({ ok: true, ignored: "no_call_id" });
      const role: "assistant" | "user" | "system" | "tool" =
        event?.role || event?.transcript?.role || "user";
      const text: string =
        event?.transcript?.text ||
        event?.transcript ||
        event?.text ||
        "";
      handleTranscriptTurn({ vapiCallId, role, text, eventPhone, controlUrl: controlUrl(event?.call) }).catch((err) =>
        console.warn("[callSignals] turn failed:", (err as Error).message),
      );
      return res.status(200).json({ ok: true });
    }

    if (type === "function-call" || type === "tool-calls") {
      try {
        const toolCalls =
          event?.toolCallList ??
          event?.toolCalls ??
          (event?.functionCall ? [event.functionCall] : []);
        const vapiCallId: string | undefined =
          event?.call?.id || event?.callId;
        if (!vapiCallId) return res.status(400).json({ error: "missing_call_id" });

        const results: Array<{ name: string; toolCallId?: string; result: unknown }> = [];
        for (const tc of toolCalls) {
          const fn = tc?.function ?? tc;
          const name: string = fn?.name ?? "";
          const argsRaw = fn?.arguments ?? "{}";
          let args: Record<string, unknown> = {};
          try {
            const parsed: unknown = typeof argsRaw === "string" ? JSON.parse(argsRaw) : argsRaw;
            if (parsed && typeof parsed === "object") args = parsed as Record<string, unknown>;
          } catch {
            args = {};
          }

          let result: unknown = { ok: false, message: "Unknown tool." };
          switch (name) {
            case "check_calendar_availability":
              result = await handleCheckAvailability(vapiCallId, args as never);
              break;
            case "book_meeting":
              result = await handleBookMeeting(vapiCallId, args as never);
              break;
            case "lookup_pricing":
              result = await handleLookupPricing(vapiCallId, args as never);
              break;
            case "send_followup_email":
              result = await handleSendFollowup(vapiCallId, args as never);
              break;
            case "escalate_to_human":
              result = await handleEscalate(vapiCallId, args as never);
              break;
            case "log_fact":
              result = await handleLogFact(vapiCallId, args as never);
              break;
            case "find_similar_calls":
              result = await handleFindSimilarCalls(vapiCallId, args as never);
              break;
          }

          results.push({ name, toolCallId: tc?.id, result });
        }

        // The old single shape has no id; everything else is answered by id, as text.
        if (type === "function-call") return res.json({ result: results[0]?.result });
        return res.json({
          results: results.map((r) => ({
            name: r.name,
            toolCallId: r.toolCallId,
            result: JSON.stringify(r.result),
          })),
        });
      } catch (err: any) {
        console.error("[Vapi tool-call] error:", err?.name, err?.code);
        return res.status(500).json({ error: "tool_dispatch_failed" });
      }
    }

    const callId: string | undefined = event?.call?.id || event?.callId;
    if (!callId) return res.status(200).json({ ok: true, ignored: true });

    // Only the report has the result. A late "ended" without a reason made an
    // unanswered call a completed one (CAL-037).
    if (type !== "end-of-call-report") return res.status(200).json({ ok: true, ignored: true });

    try {
      const transcriptRaw = event?.transcript || event?.artifact?.transcript;
      const transcript: string | null = transcriptRaw
        ? typeof transcriptRaw === "string"
          ? transcriptRaw
          : JSON.stringify(transcriptRaw)
        : null;
      const summary: string | null = event?.analysis?.summary || event?.summary || null;

      const reason = event?.endedReason || event?.call?.endedReason;

      // First of all, also for voicemail, a demo, an unknown call and a closed
      // organisation: such a person must not become due again (CAL-096).
      await saveFinalOptOut({ vapiCallId: callId, transcript, summary, eventPhone, voicemail: reason === "voicemail" });

      const existing = await prisma.callLog.findUnique({
        where: { vapiCallId: callId },
      });
      if (!existing) return res.status(200).json({ ok: true, unknown: true });

      let status = "COMPLETED";
      if (reason === "customer-did-not-answer" || reason === "ring-timeout") {
        status = "NO_ANSWER";
      } else if (reason === "voicemail") {
        status = "VOICEMAIL";
      }

      const duration = callSeconds(event) ?? existing.duration;

      // Wave F7 — extract per-call cost + token breakdown from the
      // Vapi end-of-call event. Vapi reports total cost in $; we store
      // it as cents on vapiCostCents for the rollup. Token counts come
      // from event.costBreakdown.llmPromptTokens / llmCompletionTokens
      // when present.
      const vapiCostCents =
        typeof event?.cost === "number" ? Math.round(event.cost * 100) : null;
      const geminiTokensIn =
        event?.costBreakdown?.llmPromptTokens ?? event?.usage?.promptTokens ?? null;
      const geminiTokensOut =
        event?.costBreakdown?.llmCompletionTokens ?? event?.usage?.completionTokens ?? null;

      // For an organisation that is being deleted, keep what the call cost and
      // nothing that was said: no transcript, push, embedding or job (CAL-070).
      const owner = await prisma.lead.findUnique({
        where: { id: existing.leadId },
        select: { organizationId: true, campaign: { select: { name: true } } },
      });
      if (owner && (await isOrgClosed(owner.organizationId))) {
        await prisma.callLog.update({
          where: { vapiCallId: callId },
          data: {
            status,
            duration,
            cost: event?.cost ?? undefined,
            costBreakdown: event?.costBreakdown ?? undefined,
            vapiCostCents: vapiCostCents ?? undefined,
            geminiTokensIn: geminiTokensIn ?? undefined,
            geminiTokensOut: geminiTokensOut ?? undefined,
          },
        });
        return res.json({ ok: true });
      }

      // Before the write below, which removes the outreach tag from the summary: if
      // this fails, Vapi sends the report again and nothing is lost.
      const booking = owner && (await prisma.calendarBooking.findFirst({
        where: { organizationId: owner.organizationId, bookedByCallId: callId, status: { not: "CANCELED" } },
        select: { id: true },
      }));
      const outcome = callOutcome({ status, summary, transcript, booked: !!booking });

      await prisma.callLog.upsert({
        where: { vapiCallId: callId },
        update: {
          status,
          duration,
          transcript: transcript ?? existing.transcript,
          summary: summary ?? existing.summary,
          cost: event?.cost ?? existing.cost,
          costBreakdown: event?.costBreakdown ?? (existing as any).costBreakdown,
          vapiCostCents: vapiCostCents ?? undefined,
          geminiTokensIn: geminiTokensIn ?? undefined,
          geminiTokensOut: geminiTokensOut ?? undefined,
        },
        create: {
          vapiCallId: callId,
          leadId: existing.leadId,
          status,
          duration: duration || 0,
          transcript,
          summary,
          cost: event?.cost ?? null,
          costBreakdown: event?.costBreakdown ?? undefined,
          vapiCostCents,
          geminiTokensIn,
          geminiTokensOut,
        },
      });

      // Deleted since the check above: the erase may already have passed this row (CAL-106).
      if (owner && (await isOrgClosed(owner.organizationId))) {
        await prisma.callLog.update({
          where: { vapiCallId: callId },
          data: { transcript: "[REDACTED]", summary: "[REDACTED]" },
        });
        return res.json({ ok: true });
      }

      // The demo route handles its own result: no push, embedding or follow-up
      // job, which would qualify it twice and schedule a retry (CAL-093).
      if (owner?.campaign?.name === "__DEMO__") return res.json({ ok: true });

      // Wave G1 — push the call summary to GHL as a contact note +
      // status field bump if the org has an ACTIVE GhlConnection.
      // Fire-and-forget; crm-service handles the dedupe + idempotency.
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

      // Wave F6 — post-call talk-ratio alert (AI over-talking detector).
      if (transcript) {
        rollupTalkRatio(existing.id, typeof transcript === "string" ? transcript : "")
          .catch((err) => console.warn("[callSignals] rollup failed:", (err as Error).message));
      }

      // Wave F4 — index the transcript for RAG retrieval. Fire-and-forget;
      // failures don't block the callCompleted job. Re-runnable: indexCallTranscript
      // wipes prior chunks for the same callLogId before inserting.
      if (transcript) {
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
          vapiCallId: callId,
          status,
          qualified: outcome === "BOOKED" || outcome === "INTERESTED",
          booked: outcome === "BOOKED",
          rejected: outcome === "NOT_INTERESTED",
        });
      } catch (err) {
        console.warn("[promptOutcome] attribution failed:", (err as Error).message);
      }

      // Enqueue follow-up work (Gemini qualification, lead status flip,
      // qualified-lead email). campaign-service consumes "callCompleted" jobs
      // off the shared "campaign-calls" BullMQ queue.
      // With Redis away the job is queued once it is back; Vapi isn't kept waiting.
      await within(
        callQueue.add(
          "callCompleted",
          { vapiCallId: callId, callLogId: existing.id, leadId: existing.leadId },
          {
            jobId: `callCompleted-${callId}`,
            attempts: 3,
            backoff: { type: "exponential", delay: 60_000 },
          }
        ),
        3_000
      ).catch((err: unknown) => {
        console.error(`[calling-service] callCompleted not queued for ${callId}:`, (err as Error)?.message);
      });

      // Wave D — outreach orchestrator callback. The /internal/outreach-call
      // entrypoint stamps the recipient id into CallLog.summary as
      // "__outreach_recipient__:<id>"; if present, POST the disposition back
      // to notification-service so the multi-channel state machine advances.
      const tag = (existing.summary || "").match(
        /__outreach_recipient__:([a-z0-9_-]+)/i,
      );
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

      res.json({ ok: true });
    } catch (err: any) {
      // Not its text: a database error can quote the transcript or the number.
      console.error("[Vapi webhook] error:", err?.name, err?.code);
      res.status(500).json({ error: "webhook processing failed" });
    }
  }
);

export default router;

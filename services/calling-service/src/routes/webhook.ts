import express, { Request, Response } from "express";
import crypto from "crypto";
import { requireEnv } from "../lib/env.js";
import { signedBody } from "../lib/webhookBody.js";
import { toolArgs } from "../lib/toolArgs.js";
import { CALL_BACK, DO_NOT_CALL, controlUrl, customerNumber, eventType, readResult } from "../lib/vapiEvent.js";
import { saveCallResult } from "../services/callResult.js";
import {
  handleCheckAvailability,
  handleBookMeeting,
  handleLookupPricing,
  handleSendFollowup,
  handleCallBack,
  handleLogFact,
  handleDoNotCall,
  handleFindSimilarCalls,
} from "../services/callTools.js";
import { handleTranscriptTurn } from "../services/callSignals.js";
import { adoptVendorCall } from "../services/callClaim.js";
import { describeVendorError } from "@callora/shared";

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
 * Verifies HMAC-SHA256 signature against raw body. Idempotent: see
 * services/callResult.ts.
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
    const eventPhone = customerNumber(event);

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
        console.warn("[callSignals] turn failed:", describeVendorError(err)),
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
          const args = toolArgs(fn?.arguments);

          let result: unknown = { ok: false, message: "Unknown tool." };
          // One tool that fails doesn't take the others' answers with it.
          try {
            switch (name) {
              case "check_calendar_availability":
                result = await handleCheckAvailability(vapiCallId, args);
                break;
              case "book_meeting":
                result = await handleBookMeeting(vapiCallId, args);
                break;
              case "lookup_pricing":
                result = await handleLookupPricing(vapiCallId, args);
                break;
              case "send_followup_email":
                result = await handleSendFollowup(vapiCallId, args);
                break;
              case CALL_BACK:
              case "escalate_to_human":
                result = await handleCallBack(vapiCallId, args);
                break;
              case DO_NOT_CALL:
                result = await handleDoNotCall(vapiCallId, eventPhone);
                break;
              case "log_fact":
                result = await handleLogFact(vapiCallId, args);
                break;
              case "find_similar_calls":
                result = await handleFindSimilarCalls(vapiCallId, args);
                break;
            }
          } catch (err) {
            console.error("[Vapi tool-call] error:", name, describeVendorError(err));
            result = { ok: false, message: "That couldn't be done. Don't say that it was." };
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
      const saved = await saveCallResult(callId, readResult(event), { report: true });
      if (saved === "unknown_call") return res.status(200).json({ ok: true, unknown: true });
      res.json({ ok: true });
    } catch (err: any) {
      // Not its text: a database error can quote the transcript or the number.
      console.error("[Vapi webhook] error:", err?.name, err?.code);
      res.status(500).json({ error: "webhook processing failed" });
    }
  }
);

export default router;

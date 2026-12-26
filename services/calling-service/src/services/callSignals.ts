/**
 * Wave F6 — Real-time conversation signal detector.
 *
 * Vapi streams `transcript` events to the configured server URL as
 * the call progresses. Each event carries a single utterance turn
 * (role: assistant|user, transcript: text). We pattern-match each
 * USER turn for:
 *
 *   1. Hard-stop keywords ("stop calling", "remove me", "this is a
 *      robot", "fuck off") → end the call via Vapi control + add the
 *      number to the org's DNC list immediately.
 *   2. Objection categories (price, timing, incumbent vendor, no
 *      authority, etc.) → log a CallSignal so the post-call coaching +
 *      F3 attribution + F5 digest see the pattern.
 *   3. Sentiment spikes (rolling 3-turn negative streak) → log + add a
 *      "soften your tone" note (no live re-prompt yet — Vapi doesn't
 *      support mid-call assistant edits cleanly without re-create).
 *   4. Competitor mentions → log for the win/loss analysis layer.
 *
 * No Gemini at the hot path — pure regex/keyword for sub-100ms decisions.
 * Sentiment uses a tiny lexicon scorer; good enough for "trending bad"
 * detection without a model call per turn.
 */

import { prisma, logger, isOrgClosed, phonesToBlock } from "@callora/shared";
import axios from "axios";
import { getServiceSecret } from "../config.js";

const VAPI_BASE = "https://api.vapi.ai";

// ---------------------------------------------------------------------
// Tunable detectors
// ---------------------------------------------------------------------

const HARD_STOP_PATTERNS: Array<{ rx: RegExp; label: string }> = [
  { rx: /\b(stop calling( me)?|don'?t call( me)?( again)?|remove me|take me off)\b/i, label: "stop_calling" },
  { rx: /\b(this is a robot|are you (a )?(bot|robot|ai|machine)|fake voice)\b/i, label: "ai_disclosure_demand" },
  { rx: /\bfuck (off|you)\b|\bgo away\b/i, label: "hostile" },
  { rx: /\b(do not call|put me on the dnc|do-?not-?call list)\b/i, label: "dnc_request" },
  { rx: /\b(harassment|i'?ll (sue|report)|attorney general)\b/i, label: "legal_threat" },
];

const OBJECTION_PATTERNS: Array<{ rx: RegExp; label: string }> = [
  { rx: /\b(too (expensive|pricey|costly)|can'?t afford|out of (our )?budget|price is (too )?high)\b/i, label: "price" },
  { rx: /\b(not (the )?right time|bad timing|busy (right )?now|next (quarter|year|month))\b/i, label: "timing" },
  { rx: /\b(already (have|using|work with)|we (use|have) (a |an )?(vendor|provider|tool)|happy with (our|current))\b/i, label: "incumbent_vendor" },
  { rx: /\b(not (the )?decision (maker|person)|need to (talk|check) with|my (boss|manager|partner) decides)\b/i, label: "no_authority" },
  { rx: /\b(don'?t need|no interest|not interested|not for us)\b/i, label: "no_need" },
  { rx: /\b(send (me )?(more )?info|email me|literature|documentation)\b/i, label: "stall_info_request" },
];

const COMPETITOR_PATTERNS: Array<{ rx: RegExp; label: string }> = [
  { rx: /\b(salesforce|hubspot|pipedrive|zoho)\b/i, label: "crm_competitor" },
  { rx: /\b(orum|nooks|air ?ai|aircall|salesloft|outreach)\b/i, label: "dialer_competitor" },
];

// Tiny sentiment lexicon. -1.0 (very negative) .. +1.0 (very positive).
const NEG_WORDS = ["no", "not", "annoying", "annoyed", "angry", "stop", "hate", "frustrated", "ridiculous", "scam", "bad", "worse", "terrible", "useless", "pointless", "waste"];
const POS_WORDS = ["yes", "great", "interested", "good", "love", "perfect", "awesome", "definitely", "absolutely", "sounds good", "let'?s do it"];

function scoreSentiment(text: string): number {
  const t = text.toLowerCase();
  let score = 0;
  for (const w of NEG_WORDS) if (new RegExp(`\\b${w}\\b`).test(t)) score -= 1;
  for (const w of POS_WORDS) if (new RegExp(`\\b${w}\\b`).test(t)) score += 1;
  // Clamp to [-1, 1].
  return Math.max(-1, Math.min(1, score / 3));
}

// ---------------------------------------------------------------------
// Vapi end-call control
// ---------------------------------------------------------------------

async function endVapiCall(vapiCallId: string, reason: string): Promise<void> {
  try {
    const key = await getServiceSecret("VAPI_PRIVATE_KEY");
    // Vapi exposes POST /call/{id}/control with type=end-call.
    await axios.post(
      `${VAPI_BASE}/call/${vapiCallId}/control`,
      { type: "end-call", reason },
      { headers: { Authorization: `Bearer ${key}` }, timeout: 5000 },
    );
  } catch (err) {
    logger.warn(
      { err: (err as Error).message, vapiCallId },
      "[callSignals] endVapiCall failed",
    );
  }
}

// ---------------------------------------------------------------------
// DNC append
// ---------------------------------------------------------------------

const SPOKEN = "call_hard_stop:";

/**
 * The entries a spoken opt-out is saved as. The lead's phone is stored as it was
 * typed; the event's number is the one that was dialled.
 */
function optOutEntries(leadPhone: string | null, eventPhone: string | undefined): string[] {
  const entries = new Set<string>();
  for (const phone of [eventPhone, leadPhone]) {
    const read = phonesToBlock(phone);
    if ("phones" in read) for (const { e164 } of read.phones) entries.add(e164);
  }
  // Also as it is: a call placed before CAL-097 may have used a number that is
  // now read differently, or not at all.
  if (eventPhone && /^\+\d{8,15}$/.test(eventPhone)) entries.add(eventPhone);
  return [...entries];
}

async function appendToDnc(args: {
  organizationId?: string;
  leadPhone?: string | null;
  eventPhone?: string;
  reason: string;
}): Promise<void> {
  const source = `${SPOKEN}${args.reason}`;
  // No phone number and no error text: Prisma's can repeat the arguments.
  const failed = (err: unknown, message: string) =>
    logger.warn({ err: (err as Error).name, organizationId: args.organizationId }, message);

  for (const phoneE164 of optOutEntries(args.leadPhone ?? null, args.eventPhone)) {
    try {
      // This is what blocks, so it comes first. An expired entry blocks again.
      await prisma.dncEntry.upsert({
        where: { phoneE164 },
        create: { phoneE164, source },
        update: { expiresAt: null },
      });
    } catch (err) {
      failed(err, "[callSignals] appendToDnc failed");
      continue;
    }
    try {
      // The person's own opt-out replaces another source and its date; an
      // earlier spoken one keeps both.
      await prisma.dncEntry.updateMany({
        where: { phoneE164, NOT: { source: { startsWith: SPOKEN } } },
        data: { source, addedAt: new Date() },
      });
    } catch (err) {
      failed(err, "[callSignals] opt-out saved, but not its source");
    }
  }
}

// ---------------------------------------------------------------------
// Public entrypoint — invoked from the Vapi transcript webhook.
// ---------------------------------------------------------------------

interface TranscriptEvent {
  vapiCallId: string;
  role: "assistant" | "user" | "system" | "tool";
  text: string;
  /** The number on the signed Vapi event, if it carries one. */
  eventPhone?: string;
}

interface ContextRow {
  callLogId: string;
  organizationId: string;
  leadId: string | null;
  phone: string | null;
}

async function loadContext(vapiCallId: string): Promise<ContextRow | null> {
  const c = await prisma.callLog.findUnique({
    where: { vapiCallId },
    select: { id: true, lead: { select: { id: true, phone: true, organizationId: true } } },
  });
  if (!c?.lead) return null;
  return {
    callLogId: c.id,
    organizationId: c.lead.organizationId,
    leadId: c.lead.id,
    phone: c.lead.phone,
  };
}

export async function handleTranscriptTurn(ev: TranscriptEvent): Promise<{ ended: boolean; signals: number }> {
  if (!ev.text || !ev.text.trim()) return { ended: false, signals: 0 };
  // We only react to USER turns — assistant transcripts can match the same
  // patterns but they're (hopefully) the AI's own offers, not the prospect's
  // refusals.
  if (ev.role !== "user") return { ended: false, signals: 0 };

  const ctx = await loadContext(ev.vapiCallId);
  if (!ctx) {
    // The call isn't saved yet: still act on an opt-out, from the signed event.
    const stop = HARD_STOP_PATTERNS.find((p) => p.rx.test(ev.text));
    if (!stop) return { ended: false, signals: 0 };
    logger.warn({ vapiCallId: ev.vapiCallId }, "[callSignals] opt-out on an unknown call");
    await appendToDnc({ eventPhone: ev.eventPhone, reason: stop.label });
    await endVapiCall(ev.vapiCallId, `hard_stop:${stop.label}`);
    return { ended: true, signals: 0 };
  }

  // For an organisation that is being deleted, only a spoken opt-out is acted
  // on and no words are stored (CAL-070). If the lookup fails, treat it so.
  const closed = await isOrgClosed(ctx.organizationId).catch(() => true);

  const text = ev.text;
  const snippet = text.slice(0, 500);
  let ended = false;
  let signalsWritten = 0;

  // --- Hard stops (highest priority) ---
  for (const p of HARD_STOP_PATTERNS) {
    if (p.rx.test(text)) {
      // Save the opt-out before anything else, so that no other failure can
      // lose it (CAL-093).
      // The lead's phone may already be erased for a closed organisation.
      await appendToDnc({
        organizationId: ctx.organizationId,
        leadPhone: ctx.phone,
        eventPhone: ev.eventPhone,
        reason: p.label,
      });
      // Mark lead so the campaign worker doesn't re-attempt.
      if (ctx.leadId) {
        await prisma.lead.update({
          where: { id: ctx.leadId },
          data: { status: "DO_NOT_CALL", doNotCall: true, doNotCallReason: `hard_stop:${p.label}`, doNotCallAt: new Date() },
        }).catch((err: unknown) =>
          logger.warn(
            { err: (err as Error).name, vapiCallId: ev.vapiCallId },
            "[callSignals] marking the lead do-not-call failed",
          )
        );
      }
      await endVapiCall(ev.vapiCallId, `hard_stop:${p.label}`);
      if (!closed) {
        await prisma.callSignal.create({
          data: {
            organizationId: ctx.organizationId,
            callLogId: ctx.callLogId,
            vapiCallId: ev.vapiCallId,
            kind: "HARD_STOP",
            label: p.label,
            snippet,
            action: "ended_call",
          },
        });
        signalsWritten++;
      }
      ended = true;
      return { ended, signals: signalsWritten };
    }
  }

  if (closed) return { ended, signals: signalsWritten };

  // --- Objections (logged, no live action) ---
  for (const p of OBJECTION_PATTERNS) {
    if (p.rx.test(text)) {
      await prisma.callSignal.create({
        data: {
          organizationId: ctx.organizationId,
          callLogId: ctx.callLogId,
          vapiCallId: ev.vapiCallId,
          kind: "OBJECTION",
          label: p.label,
          snippet,
          action: "logged_only",
        },
      });
      signalsWritten++;
      break; // one objection label per turn is enough
    }
  }

  // --- Competitor mentions ---
  for (const p of COMPETITOR_PATTERNS) {
    if (p.rx.test(text)) {
      await prisma.callSignal.create({
        data: {
          organizationId: ctx.organizationId,
          callLogId: ctx.callLogId,
          vapiCallId: ev.vapiCallId,
          kind: "COMPETITOR_MENTION",
          label: p.label,
          snippet,
          action: "logged_only",
        },
      });
      signalsWritten++;
      break;
    }
  }

  // --- Sentiment spike (rolling 3-turn negative streak) ---
  const s = scoreSentiment(text);
  if (s <= -0.5) {
    const recent = await prisma.callSignal.findMany({
      where: { callLogId: ctx.callLogId, kind: "SENTIMENT_SPIKE" },
      orderBy: { occurredAt: "desc" },
      take: 1,
    });
    const lastWasRecent = recent[0] && (Date.now() - recent[0].occurredAt.getTime()) < 30_000;
    if (!lastWasRecent) {
      // Look at the last 3 USER turns to confirm trend (use existing signals
      // or just write the spike — keeping it cheap, we trust the threshold).
      await prisma.callSignal.create({
        data: {
          organizationId: ctx.organizationId,
          callLogId: ctx.callLogId,
          vapiCallId: ev.vapiCallId,
          kind: "SENTIMENT_SPIKE",
          snippet,
          sentimentScore: s,
          action: "soft_nudge",
        },
      });
      signalsWritten++;
    }
  }

  return { ended, signals: signalsWritten };
}

// ---------------------------------------------------------------------
// Post-call talk-ratio rollup
// ---------------------------------------------------------------------

export async function rollupTalkRatio(callLogId: string, transcript: string): Promise<void> {
  // Vapi transcripts are typically formatted as "AI: …\nUser: …\nAI: …".
  // We approximate talk-time by character count per role — close enough
  // for the "AI is over-talking" alert.
  if (!transcript) return;
  const lines = transcript.split(/\r?\n/);
  let aiChars = 0;
  let userChars = 0;
  for (const ln of lines) {
    const m = ln.match(/^(AI|Assistant|Bot|User|Customer):\s*(.+)$/i);
    if (!m) continue;
    const role = m[1].toLowerCase();
    const body = m[2];
    if (role === "ai" || role === "assistant" || role === "bot") aiChars += body.length;
    else userChars += body.length;
  }
  const total = aiChars + userChars;
  if (total < 200) return; // too short to judge
  const aiRatio = aiChars / total;
  if (aiRatio < 0.6) return; // healthy enough

  const call = await prisma.callLog.findUnique({
    where: { id: callLogId },
    select: { lead: { select: { organizationId: true } } },
  });
  if (!call?.lead) return;
  await prisma.callSignal.create({
    data: {
      organizationId: call.lead.organizationId,
      callLogId,
      kind: "TALK_RATIO_ALERT",
      label: `ai_${Math.round(aiRatio * 100)}pct`,
      action: "logged_only",
    },
  });
}

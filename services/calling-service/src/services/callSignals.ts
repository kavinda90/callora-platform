/**
 * Wave F6 — Real-time conversation signal detector.
 *
 * Vapi streams `transcript` events to the configured server URL as
 * the call progresses. Each event carries a single utterance turn
 * (role: assistant|user, transcript: text). We pattern-match each
 * USER turn for:
 *
 *   1. Hard-stop keywords ("stop calling", "remove me", "fuck off") →
 *      end the call via Vapi control + add the number to the DNC list
 *      immediately. "Are you a robot?" is a question: the AI answers it
 *      (D-035, CAL-296).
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

import { prisma, logger, isOrgClosed, phonesToBlock, reportError, describeVendorError } from "@callora/shared";
import axios from "axios";
import { getCall } from "./vapiClient.js";
import { askedToStop, clearlyAskedToStop, personsWords } from "../lib/callOutcome.js";
import { objectionInFrench } from "../lib/frenchOutcome.js";
import { clearlyAskedInFrench, soundsRecordedInFrench, withoutFrenchMenus } from "../lib/frenchOptOut.js";
import { controlUrl } from "../lib/vapiEvent.js";

// ---------------------------------------------------------------------
// Tunable detectors
// ---------------------------------------------------------------------

const HARD_STOP_PATTERNS: Array<{ rx: RegExp; label: string }> = [
  { rx: /\b(stop calling( me)?|don'?t call( me)?( again)?(?! (it|that|the shots)\b)|remove me|take me off)\b/i, label: "stop_calling" },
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

/**
 * Each call has its own address for this. It is on the event, or on the call
 * itself. It takes no key, so ours is not sent.
 */
async function endVapiCall(vapiCallId: string, eventUrl: string | null | undefined): Promise<void> {
  try {
    const url = eventUrl ?? controlUrl(await getCall(vapiCallId));
    if (!url) throw new Error("no control address");
    await axios.post(url, { type: "end-call" }, { timeout: 5000, maxRedirects: 0 });
  } catch (err) {
    logger.warn(
      { err: describeVendorError(err), vapiCallId },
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
}): Promise<boolean> {
  const entries = optOutEntries(args.leadPhone ?? null, args.eventPhone);
  let saved = entries.length > 0;
  const source = `${SPOKEN}${args.reason}`;
  // No phone number and no error text: Prisma's can repeat the arguments.
  const failed = (err: unknown, message: string) =>
    logger.warn({ err: (err as Error).name, organizationId: args.organizationId }, message);

  for (const phoneE164 of entries) {
    try {
      // This is what blocks, so it comes first. An expired entry blocks again.
      await prisma.dncEntry.upsert({
        where: { phoneE164 },
        create: { phoneE164, source },
        update: { expiresAt: null },
      });
    } catch (err) {
      failed(err, "[callSignals] appendToDnc failed");
      saved = false;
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
  return saved;
}

/** A recorded greeting or menu, not a person: "to opt out of recording, press 2". */
const RECORDING = /\bpress\s+(?:\d|one|two|three|four|five|six|seven|eight|nine|zero|star|pound)\b|\b(?:after|at)\s+the\s+(?:tone|beep)\b|\bleave\s+(?:a|your|us\s+a)\s+(?:\w+\s+)?message\b|\byou(?:'ve|\s+have)\s+reached\b|\bif\s+this\s+is\s+an\s+emergency\b/i;
const PERSONAL = /\b(?:call|calling|contact|contacting|text|phone)\s+(?:me|us)\b|\bmy\s+number\b|\bstop\s+calling\b|\b(?:take|remove)\s+(?:me|us)\b/i;
const isRecording = (words: string): boolean =>
  (RECORDING.test(words) && !PERSONAL.test(words) && !clearlyAskedInFrench(withoutFrenchMenus(words))) ||
  // A person's request in any language counts, next to words that a greeting has too.
  (soundsRecordedInFrench(words) && !optOutReason(withoutFrenchMenus(words)));

/** Why these words clearly are an opt-out, or null. */
function optOutReason(words: string): string | null {
  const plain = words.replace(/[\u2018\u2019]/g, "'");
  return HARD_STOP_PATTERNS.find((p) => p.rx.test(plain))?.label ?? (clearlyAskedToStop(plain) ? "opt_out" : null);
}

/** Something the person said in this call may be a request to stop, also an unclear one. */
export function personAskedToStop(transcript: string): boolean {
  const words = personsWords(transcript);
  return !!optOutReason(words) || askedToStop(null, words);
}

/** The lead of a call that has no call log yet. */
async function attemptContext(vapiCallId: string): Promise<Omit<ContextRow, "callLogId"> | null> {
  const attempt = await prisma.contactAttempt.findFirst({
    where: { vendorId: vapiCallId, channel: "CALL" },
    select: { organizationId: true, leadId: true },
  });
  if (!attempt?.leadId) return null;
  const lead = await prisma.lead.findFirst({
    where: { id: attempt.leadId, organizationId: attempt.organizationId },
    select: { phone: true },
  });
  return lead && { organizationId: attempt.organizationId, leadId: attempt.leadId, phone: lead.phone };
}

/** The number that was dialled, when neither the lead nor the event has it any more. */
async function dialledNumber(vapiCallId: string): Promise<string | undefined> {
  const attempt = await prisma.contactAttempt.findFirst({
    where: { vendorId: vapiCallId, channel: "CALL" },
    select: { destination: true },
  });
  const number: unknown = attempt?.destination || (await getCall(vapiCallId))?.customer?.number;
  return typeof number === "string" ? number : undefined;
}

/**
 * Looks for an opt-out in a finished call, whatever its result: a live turn can
 * be lost (CAL-096). Throws if one can't be saved, so that nothing else happens
 * and Vapi sends the report again.
 *
 * The person's own clear words block the number for every customer. A summary is
 * the model's words, a voicemail greeting a menu ("to opt out, press 2"), and some
 * sentences are only maybe meant so: those block it for this customer only.
 */
export async function saveFinalOptOut(ev: {
  vapiCallId: string;
  transcript: string | null;
  summary: string | null;
  eventPhone?: string;
  voicemail: boolean;
  aiOptOut?: boolean;
}): Promise<void> {
  const words = personsWords(ev.transcript ?? "");
  const spoken = optOutReason(words.split("\n").filter((line) => !isRecording(line)).join("\n"));
  const reason = spoken ?? optOutReason(words) ?? (askedToStop(null, words) ? "opt_out" : null) ?? (askedToStop(ev.summary, null) ? "opt_out" : null) ?? (ev.aiOptOut ? AI_OPT_OUT : null);
  if (reason) await saveOptOut({ ...ev, reason, everywhere: !!spoken && !ev.voicemail });
}

/** Its own reason, so that a mistake of the model can be told from a person's words. */
const AI_OPT_OUT = "ai_opt_out";
/** As saved on the lead. */
export const AI_MARK = `hard_stop:${AI_OPT_OUT}`;

/**
 * The AI's own tool, during the call (CAL-285): the model's judgement, so for this
 * customer only. Without a lead it throws, and the finished call's result decides.
 */
export async function saveAiOptOut(vapiCallId: string, eventPhone?: string): Promise<void> {
  await saveOptOut({ vapiCallId, eventPhone, reason: AI_OPT_OUT, everywhere: false, live: true });
}

/** Throws if it can't be saved. */
async function saveOptOut(ev: { vapiCallId: string; eventPhone?: string; reason: string; everywhere: boolean; live?: boolean }): Promise<void> {
  const { reason } = ev;

  const ctx = (await loadContext(ev.vapiCallId)) ?? (await attemptContext(ev.vapiCallId));
  if (ctx?.leadId) {
    // One marked during the call keeps its reason and date.
    await prisma.lead.updateMany({
      where: { id: ctx.leadId, organizationId: ctx.organizationId, doNotCall: false },
      data: { status: "DO_NOT_CALL", doNotCall: true, doNotCallReason: `hard_stop:${reason}`, doNotCallAt: new Date() },
    });
    if (!ev.everywhere) return;
  }
  if (ev.live) throw Object.assign(new Error("no lead to mark yet"), { name: "OptOutNotSavedError" });
  // A call we have no record of at all has no lead to mark, so there an unclear
  // one goes on the shared list too: the safer mistake.

  const known = optOutEntries(ctx?.phone ?? null, ev.eventPhone).length > 0;
  const saved = await appendToDnc({
    organizationId: ctx?.organizationId,
    leadPhone: ctx?.phone,
    // If it can't be looked up, there is no number: reported below.
    eventPhone: known ? ev.eventPhone : await dialledNumber(ev.vapiCallId).catch(() => undefined),
    reason,
  });
  if (!saved) {
    const err = Object.assign(new Error("a spoken opt-out could not be saved"), { name: "OptOutNotSavedError" });
    // Counted and alerted on: after Vapi's last try a person has to do it.
    reportError("job", "calling-service", err);
    throw err;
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
  /** Where this call can be ended, if the event says so. */
  controlUrl?: string | null;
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
  if (isRecording(ev.text)) return { ended: false, signals: 0 };

  const ctx = await loadContext(ev.vapiCallId);
  if (!ctx) {
    // The call isn't saved yet: still act on an opt-out, from the signed event.
    const reason = optOutReason(ev.text);
    if (!reason) return { ended: false, signals: 0 };
    logger.warn({ vapiCallId: ev.vapiCallId }, "[callSignals] opt-out on an unknown call");
    await appendToDnc({ eventPhone: ev.eventPhone, reason });
    await endVapiCall(ev.vapiCallId, ev.controlUrl);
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
  const reason = optOutReason(text);
  if (reason) {
    // Save the opt-out before anything else, so that no other failure can
    // lose it (CAL-093).
    // The lead's phone may already be erased for a closed organisation.
    await appendToDnc({
      organizationId: ctx.organizationId,
      leadPhone: ctx.phone,
      eventPhone: ev.eventPhone,
      reason,
    });
    // Mark lead so the campaign worker doesn't re-attempt.
    if (ctx.leadId) {
      await prisma.lead.update({
        where: { id: ctx.leadId },
        data: { status: "DO_NOT_CALL", doNotCall: true, doNotCallReason: `hard_stop:${reason}`, doNotCallAt: new Date() },
      }).catch((err: unknown) =>
        logger.warn(
          { err: (err as Error).name, vapiCallId: ev.vapiCallId },
          "[callSignals] marking the lead do-not-call failed",
        )
      );
    }
    await endVapiCall(ev.vapiCallId, ev.controlUrl);
    if (!closed) {
      await prisma.callSignal.create({
        data: {
          organizationId: ctx.organizationId,
          callLogId: ctx.callLogId,
          vapiCallId: ev.vapiCallId,
          kind: "HARD_STOP",
          label: reason,
          snippet,
          action: "ended_call",
        },
      });
      signalsWritten++;
    }
    ended = true;
    return { ended, signals: signalsWritten };
  }

  if (closed) return { ended, signals: signalsWritten };

  // --- Objections (logged, no live action) ---
  // One label per turn is enough.
  const objection = OBJECTION_PATTERNS.find((p) => p.rx.test(text))?.label ?? objectionInFrench(text);
  if (objection) {
    await prisma.callSignal.create({
      data: {
        organizationId: ctx.organizationId,
        callLogId: ctx.callLogId,
        vapiCallId: ev.vapiCallId,
        kind: "OBJECTION",
        label: objection,
        snippet,
        action: "logged_only",
      },
    });
    signalsWritten++;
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

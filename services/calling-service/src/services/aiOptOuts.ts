/**
 * CAL-299, D-036 — do-not-call marks that only the AI made. An admin may take one
 * off, but never one where the person asked in their own words. The saved reason
 * alone doesn't prove that: it stays the AI's when the words are found later.
 */
import { type claimStep, phonesToBlock, prisma } from "@callora/shared";
import { auditRow } from "../lib/audit.js";
import { personsWords } from "../lib/callOutcome.js";
import type { AuthRequest } from "../middleware/requireAuth.js";
import { AI_MARK, personAskedToStop } from "./callSignals.js";

type Tx = Parameters<typeof claimStep>[0];
interface MarkedLead { id: string; businessName: string; phone: string | null; doNotCallAt: Date | null }
interface LeadsCall { leadId: string; status: string; transcript: string | null; summary: string | null }

const MAX_SHOWN = 100;
/** The end of a conversation is what counts: people ask to stop there. */
const MAX_LENGTH = 8_000;
/** By then the finished call's report has arrived, or the timer has read the result. */
const UNDO_AFTER_MS = 60 * 60_000;

/** Why a mark stays, as the page shows it. */
const REASONS = {
  asked: "They asked in their own words not to be called.",
  no_words: "We don't have what they said in the call, so the mark stays.",
  too_soon: "This can be undone an hour after the call, when all of it is saved.",
  shared_list: "This number is on the do-not-call list for all of Callora.",
} as const;

export interface AiOptOut {
  id: string;
  businessName: string;
  phone: string | null;
  markedAt: Date | null;
  /** Both sides: "Yes, please" means nothing without its question. */
  conversation: string;
  /** Only the end of the conversation is shown. */
  shortened: boolean;
  summary: string | null;
  /** Null if an admin may take the mark off. */
  keptBecause: string | null;
}

const marked = (organizationId: string) => ({ organizationId, doNotCall: true, doNotCallReason: AI_MARK, deletedAt: null });

async function judge(where: ReturnType<typeof marked> & { id?: string }): Promise<{ items: AiOptOut[]; more: boolean }> {
  const found: MarkedLead[] = await prisma.lead.findMany({
    where,
    orderBy: { doNotCallAt: "desc" },
    take: MAX_SHOWN + 1,
    select: { id: true, businessName: true, phone: true, doNotCallAt: true },
  });
  if (!found.length) return { items: [], more: false };
  const leads = found.slice(0, MAX_SHOWN);

  const calls: LeadsCall[] = await prisma.callLog.findMany({
    where: { leadId: { in: leads.map((lead) => lead.id) } },
    orderBy: { createdAt: "desc" },
    select: { leadId: true, status: true, transcript: true, summary: true },
  });
  const numbers = new Map(leads.map((lead): [string, string[]] => {
    const read = phonesToBlock(lead.phone);
    return [lead.id, "phones" in read ? read.phones.map((phone) => phone.e164) : []];
  }));
  const listed: { phoneE164: string }[] = await prisma.dncEntry.findMany({
    where: { phoneE164: { in: [...numbers.values()].flat() } },
    select: { phoneE164: true },
  });
  const shared = new Set(listed.map((entry) => entry.phoneE164));

  const items = leads.map((lead) => {
    const own = calls.filter((call) => call.leadId === lead.id);
    // No call follows a mark, so the newest is the one that made it.
    const conversation = (own[0]?.transcript ?? "").trim();
    const said = conversation !== "[REDACTED]" && personsWords(conversation).trim();
    const kept: keyof typeof REASONS | null = own.some((call) => call.transcript && personAskedToStop(call.transcript))
      ? "asked"
      : !said || own.some((call) => call.status === "IN_PROGRESS" || call.status === "UNKNOWN")
        ? "no_words"
        : numbers.get(lead.id)!.some((e164) => shared.has(e164))
          ? "shared_list"
          : !lead.doNotCallAt || Date.now() - lead.doNotCallAt.getTime() < UNDO_AFTER_MS
            ? "too_soon"
            : null;
    return {
      id: lead.id,
      businessName: lead.businessName,
      phone: lead.phone,
      markedAt: lead.doNotCallAt,
      conversation: conversation.slice(-MAX_LENGTH),
      shortened: conversation.length > MAX_LENGTH,
      // An outreach call without a summary still has our own tag there.
      summary: own[0]?.summary?.startsWith("__outreach_recipient__") ? null : own[0]?.summary ?? null,
      keptBecause: kept && REASONS[kept],
    };
  });
  return { items, more: found.length > MAX_SHOWN };
}

export const listAiOptOuts = (organizationId: string) => judge(marked(organizationId));

/**
 * Takes the mark off. This lead gets no new call by itself; the same number under
 * another lead, in a running campaign or sequence, does when its turn comes.
 */
export async function undoAiOptOut(
  user: NonNullable<AuthRequest["user"]>,
  leadId: string,
): Promise<"done" | "not_found" | { keptBecause: string }> {
  const mark = { ...marked(user.organizationId), id: leadId };
  const [found] = (await judge(mark)).items;
  if (!found) return "not_found";
  if (found.keptBecause) return { keptBecause: found.keptBecause };

  return prisma.$transaction(async (tx: Tx) => {
    // The same mark as the one judged: a new one, or the person's own words, win.
    const { count } = await tx.lead.updateMany({
      where: { ...mark, doNotCallAt: found.markedAt },
      data: { doNotCall: false, doNotCallReason: null, doNotCallAt: null, status: "CALLED", nextCallAt: null, followUpAt: null },
    });
    if (!count) return "not_found" as const;
    await tx.auditLog.create({ data: auditRow(user, "AI_OPT_OUT_UNDONE", "Lead", leadId) });
    return "done" as const;
  });
}

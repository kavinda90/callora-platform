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
interface LeadsCall { leadId: string; status: string; transcript: string | null }

const MAX_SHOWN = 100;

/** Why a mark stays, as the page shows it. */
const REASONS = {
  asked: "They asked in their own words not to be called.",
  no_words: "We don't have what they said in the call, so the mark stays.",
  shared_list: "This number is on the do-not-call list for all of Callora.",
} as const;

export interface AiOptOut {
  id: string;
  businessName: string;
  phone: string | null;
  markedAt: Date | null;
  said: string;
  /** Null if an admin may take the mark off. */
  keptBecause: string | null;
}

const marked = (organizationId: string) => ({ organizationId, doNotCall: true, doNotCallReason: AI_MARK, deletedAt: null });

async function judge(where: ReturnType<typeof marked> & { id?: string }): Promise<AiOptOut[]> {
  const leads: MarkedLead[] = await prisma.lead.findMany({
    where,
    orderBy: { doNotCallAt: "desc" },
    take: MAX_SHOWN,
    select: { id: true, businessName: true, phone: true, doNotCallAt: true },
  });
  if (!leads.length) return [];

  const calls: LeadsCall[] = await prisma.callLog.findMany({
    where: { leadId: { in: leads.map((lead) => lead.id) } },
    orderBy: { createdAt: "desc" },
    select: { leadId: true, status: true, transcript: true },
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

  return leads.map((lead) => {
    const own = calls.filter((call) => call.leadId === lead.id);
    // No call follows a mark, so the newest is the one that made it.
    const said = personsWords(own[0]?.transcript ?? "").trim();
    const kept: keyof typeof REASONS | null = own.some((call) => call.transcript && personAskedToStop(call.transcript))
      ? "asked"
      : !said || own.some((call) => call.status === "IN_PROGRESS" || call.status === "UNKNOWN")
        ? "no_words"
        : numbers.get(lead.id)!.some((e164) => shared.has(e164))
          ? "shared_list"
          : null;
    return {
      id: lead.id,
      businessName: lead.businessName,
      phone: lead.phone,
      markedAt: lead.doNotCallAt,
      said: said.slice(0, 2_000),
      keptBecause: kept && REASONS[kept],
    };
  });
}

export const listAiOptOuts = (organizationId: string): Promise<AiOptOut[]> => judge(marked(organizationId));

/** Takes the mark off. Nothing calls the person by itself afterwards. */
export async function undoAiOptOut(
  user: NonNullable<AuthRequest["user"]>,
  leadId: string,
): Promise<"done" | "not_found" | { keptBecause: string }> {
  const mark = { ...marked(user.organizationId), id: leadId };
  const [found] = await judge(mark);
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

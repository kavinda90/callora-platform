/**
 * Vapi tool-call handlers — Wave F2.
 *
 * Vapi assistants can call functions during a live call (server-tool
 * pattern: Vapi POSTs each invocation to a configured server URL and uses
 * the JSON response as the tool result the LLM sees).
 *
 * Tools shipped in Wave F2:
 *   check_calendar_availability(date) → list of bookable {start,end} slots
 *   book_meeting(startIso, name, email?, notes?) → confirmation + writes
 *       a CalendarBooking + CRM Task + Deal in PROSPECT
 *   lookup_pricing(query) → matching PricingItems (sku/name/tags fuzzy)
 *   send_followup_email → refused, and no longer offered (CAL-131)
 *   request_call_back(reason) → a CRM Task for the customer's team (CAL-286)
 *   do_not_call() → marks the lead do-not-call for this customer (CAL-285)
 *   log_fact(field, value) → records prospect-supplied data on the Lead
 *
 * Each handler is org-scoped; we resolve `organizationId` from the
 * vapiCallId → CallLog → Lead.organizationId chain. If we can't resolve
 * the org we refuse the tool call (defensive).
 *
 * Every invocation logs to CallToolEvent for analytics + debugging.
 */

import { type Prisma, prisma, logger, isOrgClosed, internalHeaders, describeVendorError } from "@callora/shared";
import { attributePromptOutcome } from "./promptResolver.js";
import { within } from "../lib/within.js";
import { CALL_BACK, DO_NOT_CALL } from "../lib/vapiEvent.js";
import { saveAiOptOut } from "./callSignals.js";
import { errorCode, syncBookingToProvider, listBusyForOrg } from "./calendarSync.js";
import { findSimilarChunks } from "./transcriptRag.js";
import { TRANSCRIPT_SEARCH_ENABLED } from "../lib/transcriptSearch.js";

// ---------------------------------------------------------------------
// Org resolution from vapiCallId
// ---------------------------------------------------------------------

interface ToolContext {
  vapiCallId: string;
  organizationId: string;
  callLogId: string;
  leadId: string | null;
  leadPhone: string | null;
  leadEmail: string | null;
}

async function resolveContext(vapiCallId: string): Promise<ToolContext | null> {
  const call = await prisma.callLog.findUnique({
    where: { vapiCallId },
    include: {
      lead: {
        select: {
          id: true,
          phone: true,
          organizationId: true,
          contact: { select: { email: true } },
          campaign: { select: { name: true } },
        },
      },
    },
  });
  if (!call?.lead) return null;
  // A demo must not book, email or transfer for real (CAL-093).
  if (call.lead.campaign?.name === "__DEMO__") return null;
  // No tool acts for an organisation that is being deleted (CAL-070).
  if (await isOrgClosed(call.lead.organizationId)) return null;
  return {
    vapiCallId,
    organizationId: call.lead.organizationId,
    callLogId: call.id,
    leadId: call.lead.id,
    leadPhone: call.lead.phone,
    leadEmail: call.lead.contact?.email ?? null,
  };
}

async function logEvent(
  ctx: ToolContext | null,
  toolName: string,
  argsJson: unknown,
  resultJson: unknown,
  durationMs: number,
  errorMessage?: string,
): Promise<void> {
  try {
    await prisma.callToolEvent.create({
      data: {
        organizationId: ctx?.organizationId ?? "unknown",
        callLogId: ctx?.callLogId ?? null,
        vapiCallId: ctx?.vapiCallId ?? null,
        toolName,
        argsJson: argsJson as Prisma.InputJsonValue,
        resultJson: resultJson as Prisma.InputJsonValue,
        errorMessage: errorMessage ?? null,
        durationMs,
      },
    });
  } catch (err) {
    logger.warn(
      { err: (err as Error).name, toolName },
      "[callTools] event log write failed",
    );
  }
}

// ---------------------------------------------------------------------
// Calendar tools
// ---------------------------------------------------------------------

interface AvailabilityArgs {
  date?: string; // YYYY-MM-DD; if omitted, "next 5 business days"
}

function parseHm(hhmm: string): { h: number; m: number } {
  const [h, m] = hhmm.split(":").map(Number);
  return { h: h || 0, m: m || 0 };
}

function* generateSlots(args: {
  date: Date;
  rule: { startTime: string; endTime: string; slotMinutes: number; timezone: string; minLeadMinutes: number };
  now: Date;
}): Generator<{ start: Date; end: Date }> {
  // Anchor "date" to midnight in the rule's timezone. We do this with a
  // best-effort approximation by treating the date string as a UTC date and
  // applying a static offset string isn't reliable across DST. So we just
  // emit slots in UTC starting at the rule's hour offset and let the org
  // accept the small DST drift; precise calendaring lands when we plug in
  // a real provider (Wave F2.1).
  const start = parseHm(args.rule.startTime);
  const end = parseHm(args.rule.endTime);
  const day0 = new Date(Date.UTC(
    args.date.getUTCFullYear(),
    args.date.getUTCMonth(),
    args.date.getUTCDate(),
    start.h,
    start.m,
  ));
  const dayEnd = new Date(Date.UTC(
    args.date.getUTCFullYear(),
    args.date.getUTCMonth(),
    args.date.getUTCDate(),
    end.h,
    end.m,
  ));
  const minBookable = new Date(args.now.getTime() + args.rule.minLeadMinutes * 60_000);

  let cur = day0;
  while (cur < dayEnd) {
    const next = new Date(cur.getTime() + args.rule.slotMinutes * 60_000);
    if (next > dayEnd) break;
    if (cur >= minBookable) yield { start: new Date(cur), end: new Date(next) };
    cur = next;
  }
}

async function bookedRangesForDay(orgId: string, day: Date): Promise<Array<{ start: Date; end: Date }>> {
  const dayStart = new Date(Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate(), 0, 0));
  const dayEnd = new Date(dayStart.getTime() + 24 * 60 * 60 * 1000);
  const rows = await prisma.calendarBooking.findMany({
    where: {
      organizationId: orgId,
      status: "CONFIRMED",
      startAt: { lt: dayEnd },
      endAt: { gt: dayStart },
    },
    select: { startAt: true, endAt: true },
  });
  const internal = rows.map((r: typeof rows[number]) => ({ start: r.startAt, end: r.endAt }));

  // Wave F3 — pull busy times from the connected external calendar so
  // the AI never offers a slot the rep already has booked elsewhere.
  let external: Array<{ start: Date; end: Date }> = [];
  try {
    external = await listBusyForOrg(orgId, dayStart, dayEnd);
  } catch (err) {
    logger.warn(
      { err: errorCode(err) },
      "[callTools] external busy fetch failed; falling back to internal-only",
    );
  }
  return internal.concat(external);
}

function overlaps(a: { start: Date; end: Date }, b: { start: Date; end: Date }): boolean {
  return a.start < b.end && b.start < a.end;
}

export async function handleCheckAvailability(
  vapiCallId: string,
  args: AvailabilityArgs,
): Promise<{ slots: Array<{ start: string; end: string }>; explanation: string }> {
  const t0 = Date.now();
  const ctx = await resolveContext(vapiCallId);
  if (!ctx) return { slots: [], explanation: "Unable to look up calendar." };

  const dayInputs: Date[] = [];
  if (args.date) {
    const d = new Date(`${args.date}T00:00:00.000Z`);
    if (!isNaN(d.getTime())) dayInputs.push(d);
  }
  if (!dayInputs.length) {
    // Default — next 5 days from now.
    const base = new Date();
    for (let i = 0; i < 5; i++) {
      dayInputs.push(new Date(Date.UTC(base.getUTCFullYear(), base.getUTCMonth(), base.getUTCDate() + i)));
    }
  }

  const rules = await prisma.availabilityRule.findMany({
    where: { organizationId: ctx.organizationId, active: true },
  });
  if (!rules.length) {
    const out = { slots: [], explanation: "No availability is configured for this account yet." };
    await logEvent(ctx, "check_calendar_availability", args, out, Date.now() - t0);
    return out;
  }

  const now = new Date();
  const out: Array<{ start: string; end: string }> = [];
  for (const day of dayInputs) {
    const isoDow = ((day.getUTCDay() + 6) % 7) + 1; // Mon=1..Sun=7
    const dayRules = rules.filter((r: typeof rules[number]) => r.weekday === isoDow);
    if (!dayRules.length) continue;
    const booked = await bookedRangesForDay(ctx.organizationId, day);
    for (const rule of dayRules) {
      for (const slot of generateSlots({ date: day, rule, now })) {
        if (booked.some((b) => overlaps(slot, b))) continue;
        out.push({ start: slot.start.toISOString(), end: slot.end.toISOString() });
        if (out.length >= 8) break;
      }
      if (out.length >= 8) break;
    }
    if (out.length >= 8) break;
  }

  const result = {
    slots: out,
    explanation: out.length
      ? `Here are the next ${out.length} open slots.`
      : "No open slots in the requested window.",
  };
  await logEvent(ctx, "check_calendar_availability", args, result, Date.now() - t0);
  return result;
}

const booked = (start: Date) => `Booked for ${start.toISOString()}. No confirmation is emailed, so don't promise one.`;

interface BookMeetingArgs {
  startIso?: string;
  name?: string;
  email?: string;
  notes?: string;
}

export async function handleBookMeeting(
  vapiCallId: string,
  args: BookMeetingArgs,
): Promise<{ ok: boolean; bookingId?: string; message: string }> {
  const t0 = Date.now();
  const ctx = await resolveContext(vapiCallId);
  if (!ctx) return { ok: false, message: "Unable to book — call context missing." };

  const start = new Date(args.startIso ?? "");
  if (isNaN(start.getTime())) {
    const out = { ok: false, message: "Invalid start time." };
    await logEvent(ctx, "book_meeting", args, out, Date.now() - t0);
    return out;
  }

  const refuse = async (message: string) => {
    const out = { ok: false, message };
    await logEvent(ctx, "book_meeting", args, out, Date.now() - t0);
    return out;
  };

  // Only a time that check_calendar_availability could have offered.
  const rules = await prisma.availabilityRule.findMany({
    where: { organizationId: ctx.organizationId, active: true },
  });
  const isoDow = ((start.getUTCDay() + 6) % 7) + 1;
  const slot = rules
    .filter((r: typeof rules[number]) => r.weekday === isoDow)
    .flatMap((rule: typeof rules[number]) => [...generateSlots({ date: start, rule, now: new Date() })])
    .find((s: { start: Date }) => s.start.getTime() === start.getTime());
  if (!slot) return refuse("That time isn't available. Offer one from check_calendar_availability.");
  const end = slot.end;

  // One organisation books one meeting at a time: Vapi sends a request again when
  // our answer is slow, and two calls can want the same slot.
  const taken = await prisma.$transaction(async (tx: Pick<typeof prisma, "$executeRaw" | "calendarBooking">) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`booking:${ctx.organizationId}`}))`;
    const mine = await tx.calendarBooking.findFirst({
      where: { organizationId: ctx.organizationId, bookedByCallId: ctx.vapiCallId, status: "CONFIRMED" },
      select: { id: true, startAt: true },
    });
    if (mine) return { mine };
    const conflict = await tx.calendarBooking.findFirst({
      where: {
        organizationId: ctx.organizationId,
        status: "CONFIRMED",
        startAt: { lt: end },
        endAt: { gt: start },
      },
      select: { id: true },
    });
    if (conflict) return { conflict };
    const booking = await tx.calendarBooking.create({
      data: {
        organizationId: ctx.organizationId,
        leadId: ctx.leadId,
        callLogId: ctx.callLogId,
        bookedByCallId: ctx.vapiCallId,
        startAt: start,
        endAt: end,
        status: "CONFIRMED",
        notes: args.notes,
      },
    });
    return { booking };
  });
  if (taken.mine) {
    if (taken.mine.startAt.getTime() !== start.getTime()) {
      return refuse(`This call already booked ${taken.mine.startAt.toISOString()}. Only a colleague can change it.`);
    }
    return { ok: true, bookingId: taken.mine.id, message: booked(start) };
  }
  if (!taken.booking) return refuse("That slot was just taken — try another.");
  const booking = taken.booking;

  // Create the Task + Deal so the rep sees the booking in their normal CRM.
  let taskId: string | null = null;
  let dealId: string | null = null;
  let contactId: string | null = null;
  try {
    if (ctx.leadId) {
      const lead = await prisma.lead.findUnique({
        where: { id: ctx.leadId },
        select: { businessName: true, contact: { select: { id: true, organizationId: true } } },
      });
      // An old wrong link can name another customer's contact (CAL-120).
      contactId = lead?.contact?.organizationId === ctx.organizationId ? lead.contact.id : null;
      const task = await prisma.task.create({
        data: {
          organizationId: ctx.organizationId,
          title: `Call booked: ${lead?.businessName ?? "prospect"}`,
          description: args.notes || `Booked mid-call by AI on ${new Date().toISOString()}`,
          dueDate: start,
          leadId: ctx.leadId,
          contactId,
        },
      });
      taskId = task.id;
      if (contactId) {
        const deal = await prisma.deal.create({
          data: {
            organizationId: ctx.organizationId,
            title: `AI booked — ${lead?.businessName ?? "prospect"}`,
            stage: "QUALIFIED",
            contactId,
            notes: `Booked at ${start.toISOString()} by AI cold call.\n${args.notes ?? ""}`,
          },
        });
        dealId = deal.id;
      }
    }
  } catch (err) {
    logger.warn({ err: (err as Error).name }, "[callTools] book_meeting CRM create failed");
  }
  if (contactId || taskId || dealId) {
    await prisma.calendarBooking
      .update({ where: { id: booking.id }, data: { contactId, taskId, dealId } })
      .catch((err: unknown) => logger.warn({ err: (err as Error).name }, "[callTools] booking not linked"));
  }

  // Wave G1 — push the booking into the org's GHL calendar (if connected).
  // Fire-and-forget; crm-service skips when no GhlConnection or no
  // defaultCalendarId is set.
  const CRM_URL = process.env.CRM_SERVICE_URL || "http://crm-service:4005";
  fetch(`${CRM_URL}/internal/ghl/push/booking`, {
    method: "POST",
    headers: internalHeaders(),
    body: JSON.stringify({ organizationId: ctx.organizationId, bookingId: booking.id }),
  }).catch((err) => logger.warn({ err: errorCode(err) }, "[ghl push] booking failed"));

  // Wave F3 — push the booking into the org's connected provider
  // (Google Calendar / Outlook). Best-effort; failure does NOT roll back
  // the local CalendarBooking — the booking row carries syncError so the
  // org can retry from the UI.
  try {
    // The person is waiting on the line. It goes on by itself after that.
    await within(syncBookingToProvider({
      organizationId: ctx.organizationId,
      bookingId: booking.id,
      startAt: start,
      endAt: end,
      summary: `Meeting — ${args.name ?? "prospect"}`,
      // Not as an attendee: Google or Outlook would then email them an
      // invitation, which hasn't been approved (CAL-088).
      description: [args.notes, args.email && `Email: ${args.email}`].filter(Boolean).join("\n") || undefined,
    }), 5_000);
  } catch (err) {
    logger.warn(
      { err: (err as Error).name },
      "[callTools] book_meeting external sync failed",
    );
  }

  // Wave F3 — booking is the highest-value outcome; attribute it to the
  // prompt variant immediately rather than waiting for end-of-call.
  try {
    await attributePromptOutcome({
      vapiCallId: ctx.vapiCallId,
      status: "COMPLETED",
      qualified: true,
      booked: true,
    });
  } catch {
    /* attribution failure is non-fatal */
  }

  const result = {
    ok: true,
    bookingId: booking.id,
    message: booked(start),
  };
  await logEvent(ctx, "book_meeting", args, result, Date.now() - t0);
  return result;
}

// ---------------------------------------------------------------------
// Pricing tool
// ---------------------------------------------------------------------

interface LookupPricingArgs {
  query?: string;
  sku?: string;
}

function fuzzyMatchScore(needle: string, item: { sku: string; name: string; tags: string[] }): number {
  const n = needle.toLowerCase();
  let score = 0;
  if (item.sku.toLowerCase().includes(n)) score += 50;
  if (item.name.toLowerCase().includes(n)) score += 30;
  for (const t of item.tags) if (t.toLowerCase().includes(n)) score += 15;
  return score;
}

export async function handleLookupPricing(
  vapiCallId: string,
  args: LookupPricingArgs,
): Promise<{ items: Array<{ sku: string; name: string; price: string; description?: string }>; explanation: string }> {
  const t0 = Date.now();
  const ctx = await resolveContext(vapiCallId);
  if (!ctx) return { items: [], explanation: "Pricing not available." };

  const all = await prisma.pricingItem.findMany({
    where: { organizationId: ctx.organizationId, active: true },
  });

  type Item = typeof all[number];
  type Scored = { i: Item; s: number };
  let matches: Item[] = all;
  if (args.sku) {
    matches = all.filter((i: Item) => i.sku.toLowerCase() === args.sku!.toLowerCase());
  } else if (args.query) {
    const q = args.query.toLowerCase().trim();
    matches = all
      .map((i: Item): Scored => ({ i, s: fuzzyMatchScore(q, i) }))
      .filter((x: Scored) => x.s > 0)
      .sort((a: Scored, b: Scored) => b.s - a.s)
      .map((x: Scored) => x.i)
      .slice(0, 5);
  }

  const items = matches.map((m: Item) => ({
    sku: m.sku,
    name: m.name,
    description: m.description ?? undefined,
    price: `${(m.priceCents / 100).toFixed(2)} ${m.currency}`,
  }));
  const result = {
    items,
    explanation: items.length ? "Here is the pricing." : "I don't have a published price for that — I'll have a rep follow up.",
  };
  await logEvent(ctx, "lookup_pricing", args, result, Date.now() - t0);
  return result;
}

// ---------------------------------------------------------------------
// Mid-call follow-up email
// ---------------------------------------------------------------------

/**
 * Always refuses (CAL-131): we have no follow-up email that carries what an email
 * to a prospect needs (opt-out check, unsubscribe link, postal address), and the
 * model chose recipient and template. No longer offered to Vapi; an assistant
 * created earlier can still ask.
 */
export async function handleSendFollowup(
  vapiCallId: string,
  args: Record<string, unknown>,
): Promise<{ ok: boolean; message: string }> {
  const t0 = Date.now();
  const out = {
    ok: false,
    message:
      "No email was sent, and none can be sent during a call. Don't promise one.",
  };
  const ctx = await resolveContext(vapiCallId);
  if (ctx) await logEvent(ctx, "send_followup_email", args, out, Date.now() - t0);
  return out;
}

// ---------------------------------------------------------------------
// Call back: they want to talk to a person (CAL-286)
// ---------------------------------------------------------------------

interface CallBackArgs {
  reason?: string;
}

async function saveCallBackTask(ctx: ToolContext, leadId: string, said: string): Promise<void> {
  const lead = await prisma.lead.findUnique({
    where: { id: leadId },
    select: { businessName: true, contact: { select: { id: true, organizationId: true } } },
  });
  const same = { organizationId: ctx.organizationId, leadId, title: `Call back: ${lead?.businessName ?? "prospect"}`, completed: false, deletedAt: null };
  const reason = said.trim().slice(0, 1_000);
  const open = await prisma.task.findFirst({ where: same, select: { id: true, description: true } });
  if (!open) {
    await prisma.task.create({
      data: {
        ...same,
        // The Tasks page shows neither the lead nor its number.
        description: ["They asked your AI caller for a person.", ctx.leadPhone && `Phone: ${ctx.leadPhone}`, reason].filter(Boolean).join("\n"),
        dueDate: new Date(),
        // An old wrong link can name another customer's contact (CAL-120).
        contactId: lead?.contact?.organizationId === ctx.organizationId ? lead.contact.id : null,
      },
    });
  } else if (reason && !open.description?.includes(reason)) {
    // Asked again with more to say. Vapi may also send the same request twice.
    await prisma.task.updateMany({
      where: { id: open.id, organizationId: ctx.organizationId },
      data: { description: `${open.description ?? ""}\n${reason}`.trim().slice(0, 5_000), dueDate: new Date() },
    });
  }
}

/**
 * Nobody is transferred: the AI promises a call back only once the customer's team
 * has a task for it. Assistants from before CAL-286 ask for `escalate_to_human`.
 */
export async function handleCallBack(vapiCallId: string, args: CallBackArgs): Promise<{ ok: boolean; message: string }> {
  const t0 = Date.now();
  const refused = { ok: false, message: "This couldn't be arranged. Say that you are sorry, and don't promise a call back." };
  const ctx = await resolveContext(vapiCallId);
  if (!ctx?.leadId) return refused;

  try {
    // Nobody is promised a call who has just refused calls (CAL-309).
    const willing = await prisma.lead.findFirst({ where: { id: ctx.leadId, organizationId: ctx.organizationId, doNotCall: false }, select: { id: true } });
    if (!willing) {
      await logEvent(ctx, CALL_BACK, args, refused, Date.now() - t0, "do_not_call");
      return refused;
    }
    await saveCallBackTask(ctx, ctx.leadId, String(args.reason ?? ""));
    const out = { ok: true, message: "Say that someone from the team will call them back. Don't say when, and don't say that you are transferring them." };
    await logEvent(ctx, CALL_BACK, args, out, Date.now() - t0);
    return out;
  } catch (err) {
    await logEvent(ctx, CALL_BACK, args, refused, Date.now() - t0, (err as Error).name);
    return refused;
  }
}

/**
 * The same from the call's result, if Vapi's request didn't reach us during the
 * call (CAL-301). Nobody is called back who doesn't want to be called.
 */
export async function saveLostCallBack(vapiCallId: string, reason: string): Promise<void> {
  const ctx = await resolveContext(vapiCallId);
  if (!ctx?.leadId) return;
  const organizationId = ctx.organizationId;
  const saved = await prisma.callToolEvent.findFirst({
    where: { organizationId, vapiCallId, toolName: CALL_BACK, errorMessage: null },
    select: { id: true },
  });
  if (saved) return;
  const lead = await prisma.lead.findFirst({ where: { id: ctx.leadId, organizationId, doNotCall: false }, select: { id: true } });
  if (!lead) return;
  await saveCallBackTask(ctx, lead.id, reason);
  await logEvent(ctx, CALL_BACK, { reason }, { ok: true, fromResult: true }, 0);
}

// ---------------------------------------------------------------------
// Log fact (prospect-supplied data captured into Lead)
// ---------------------------------------------------------------------

interface LogFactArgs {
  /** email, decision_maker, budget, timeline, objection or note. */
  field?: string;
  value?: string;
}

export async function handleLogFact(
  vapiCallId: string,
  args: LogFactArgs,
): Promise<{ ok: boolean; message: string }> {
  const t0 = Date.now();
  const ctx = await resolveContext(vapiCallId);
  if (!ctx || !ctx.leadId) return { ok: false, message: "Unable to record." };

  try {
    const value = args.value?.trim() ?? "";
    if (!value) {
      const out = { ok: false, message: "Nothing was noted: there was no text. Don't say that it was." };
      await logEvent(ctx, "log_fact", args, out, Date.now() - t0);
      return out;
    }
    const email = value.toLowerCase();
    let saved = false;
    if (args.field === "email" && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      const lead = await prisma.lead.findUnique({
        where: { id: ctx.leadId },
        select: { contactId: true, contact: { select: { email: true } } },
      });
      // Never over an address the customer has: this one was heard on the phone.
      if (lead?.contactId && !lead.contact?.email) {
        const { count } = await prisma.contact.updateMany({
          where: { id: lead.contactId, organizationId: ctx.organizationId, email: lead.contact?.email ?? null },
          data: { email },
        });
        saved = count > 0;
      }
    }
    if (!saved) {
      const content = `[mid-call] ${args.field ?? "note"}: ${value}`;
      const same = { organizationId: ctx.organizationId, leadId: ctx.leadId, content };
      // Vapi may send the same request again.
      if (!(await prisma.note.findFirst({ where: same, select: { id: true } }))) {
        // A note needs an author who exists: the organisation's first user.
        const author = await prisma.user.findFirst({
          where: { organizationId: ctx.organizationId },
          orderBy: { createdAt: "asc" },
          select: { id: true },
        });
        if (!author) throw new Error("no author");
        await prisma.note.create({ data: { ...same, type: "CALL", authorId: author.id } });
      }
    }
    const out = { ok: true, message: "Got it." };
    await logEvent(ctx, "log_fact", args, out, Date.now() - t0);
    return out;
  } catch (err) {
    // The assistant may read this aloud.
    const out = { ok: false, message: "Unable to record that." };
    await logEvent(ctx, "log_fact", args, out, Date.now() - t0, (err as Error).name);
    return out;
  }
}

// ---------------------------------------------------------------------
// Do not call (CAL-285)
// ---------------------------------------------------------------------

/**
 * Unlike the other tools it acts for a demo, and for an organisation that is being
 * deleted: an opt-out always counts. If it fails here, the finished call's result
 * still says that the AI asked for it.
 */
export async function handleDoNotCall(vapiCallId: string, eventPhone?: string): Promise<{ ok: boolean; message: string }> {
  const t0 = Date.now();
  let error: string | undefined;
  try {
    await saveAiOptOut(vapiCallId, eventPhone);
  } catch (err) {
    error = (err as Error).name;
    logger.warn({ err: describeVendorError(err), vapiCallId }, "[callTools] do-not-call not saved yet");
  }
  // The assistant may read this aloud.
  const out = { ok: !error, message: "Say in one short sentence that you are sorry for the interruption, then end the call." };
  const ctx = await resolveContext(vapiCallId).catch(() => null);
  if (ctx) await logEvent(ctx, DO_NOT_CALL, {}, out, Date.now() - t0, error);
  return out;
}

// ---------------------------------------------------------------------
// Wave F4 — RAG-backed playbook lookup ("how do my best reps handle X")
// ---------------------------------------------------------------------

const OUTCOMES = ["WON", "LOST", "OPEN", "UNKNOWN"] as const;

interface FindSimilarCallsArgs {
  query?: string;
  outcome?: string;
  topK?: string;
}

export async function handleFindSimilarCalls(
  vapiCallId: string,
  args: FindSimilarCallsArgs,
): Promise<{ snippets: Array<{ outcome: string; content: string; distance: number }>; explanation: string }> {
  const t0 = Date.now();
  if (!TRANSCRIPT_SEARCH_ENABLED) return { snippets: [], explanation: "Search unavailable." };
  const ctx = await resolveContext(vapiCallId);
  if (!ctx) return { snippets: [], explanation: "Search unavailable." };
  if (!args.query?.trim()) {
    const out = { snippets: [], explanation: "Empty query." };
    await logEvent(ctx, "find_similar_calls", args, out, Date.now() - t0);
    return out;
  }

  const hits = await findSimilarChunks({
    organizationId: ctx.organizationId,
    query: args.query,
    outcome: OUTCOMES.find((o) => o === args.outcome) ?? "WON",
    topK: Number(args.topK) || 3,
  });
  const snippets = hits.map((h) => ({
    outcome: h.outcome,
    content: h.content.slice(0, 400),
    distance: Number(h.distance.toFixed(3)),
  }));
  const result = {
    snippets,
    explanation: snippets.length
      ? `Found ${snippets.length} matching past calls.`
      : "No similar past calls found.",
  };
  await logEvent(ctx, "find_similar_calls", args, result, Date.now() - t0);
  return result;
}

// ---------------------------------------------------------------------
// Tool definitions for Vapi (sent at call create time)
// ---------------------------------------------------------------------

/** Without it Vapi fills the short wait with a line of its own, such as "This will just take a sec" (CAL-309). */
const NO_FILLER = [{ type: "request-start", content: "" }];

const ALL_TOOLS = [
  {
    type: "function",
    async: false,
    messages: NO_FILLER,
    function: {
      name: DO_NOT_CALL,
      description: "Put this person on the do-not-call list. Use it at once when they ask in any words or language not to be called again, or to be taken off the list. Not when they are only busy, not interested or want a call at another time.",
      parameters: { type: "object", properties: {} },
    },
  },
  {
    type: "function",
    async: false,
    function: {
      name: "check_calendar_availability",
      description: "Returns open meeting slots the prospect can book. Optionally pass a target date (YYYY-MM-DD).",
      parameters: {
        type: "object",
        properties: {
          date: { type: "string", description: "Optional YYYY-MM-DD. Defaults to next 5 business days." },
        },
      },
    },
  },
  {
    type: "function",
    async: false,
    function: {
      name: "book_meeting",
      description: "Book a meeting at the given start time. Use after the prospect agrees to a slot returned by check_calendar_availability.",
      parameters: {
        type: "object",
        required: ["startIso"],
        properties: {
          startIso: { type: "string", description: "ISO-8601 start time, must come from check_calendar_availability output." },
          name: { type: "string", description: "Prospect's name if collected." },
          email: { type: "string", description: "Prospect's email if they offer it. It is only noted: no invitation is sent." },
          notes: { type: "string", description: "Short note about what was discussed." },
        },
      },
    },
  },
  {
    type: "function",
    async: false,
    function: {
      name: "lookup_pricing",
      description: "Look up real pricing from the catalog. Use whenever the prospect asks how much something costs. Never guess prices.",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "Free-text query like 'starter plan' or 'annual'." },
          sku: { type: "string", description: "Exact SKU if known." },
        },
      },
    },
  },
  {
    type: "function",
    async: false,
    messages: NO_FILLER,
    function: {
      name: CALL_BACK,
      description: "Ask the team to call this person back. Use it when they ask for a person, or have questions you can't answer and want an answer. You can't transfer calls. Promise a call back only after this tool has answered ok.",
      parameters: {
        type: "object",
        properties: {
          reason: { type: "string", description: "In one sentence: what they want to talk about, and when they can be reached if they said so." },
        },
      },
    },
  },
  {
    type: "function",
    async: false,
    function: {
      name: "find_similar_calls",
      description: "Search past call transcripts for how a similar situation was handled. Use when the prospect raises an unusual objection or asks a question you don't have a scripted answer for. Returns short snippets — paraphrase, never quote verbatim.",
      parameters: {
        type: "object",
        required: ["query"],
        properties: {
          query: { type: "string", description: "Free-text — the objection or question to look up." },
          outcome: { type: "string", enum: ["WON", "LOST", "OPEN", "UNKNOWN"], description: "Defaults to WON (how successful calls handled this)." },
        },
      },
    },
  },
  {
    type: "function",
    async: false,
    messages: NO_FILLER,
    function: {
      name: "log_fact",
      description: "Record a fact you learned about the prospect (decision maker, budget, timeline, objection, email).",
      parameters: {
        type: "object",
        required: ["field", "value"],
        properties: {
          field: {
            type: "string",
            enum: ["email", "decision_maker", "budget", "timeline", "objection", "note"],
          },
          value: { type: "string" },
        },
      },
    },
  },
] as const;

/**
 * Vapi's own tool, which it runs itself: without it only the person can hang up
 * (CAL-282). Vapi says "Goodbye" first. When to use it is in SPEAKING_RULES: Vapi's
 * API schema has no description for this tool, and an unknown field could refuse the call.
 */
export const HANG_UP_TOOL = { type: "endCall" } as const;

export const VAPI_TOOLS = ALL_TOOLS.filter(
  (t) => TRANSCRIPT_SEARCH_ENABLED || t.function.name !== "find_similar_calls",
);

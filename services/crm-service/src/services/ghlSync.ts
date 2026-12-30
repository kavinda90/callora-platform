/**
 * Wave G1 — GHL ↔ Callora sync engine.
 *
 * IN  (GHL → Callora):
 *   ingestGhlContact(connection, ghlContactId)
 *     - Fetches contact from GHL, upserts a Callora Contact keyed on
 *       (organizationId, ghlContactId). Phone-conflict resolved by
 *       merging into the existing phone-keyed Contact.
 *
 * OUT (Callora → GHL):
 *   pushCallLogNote(orgId, callLogId)
 *     - Posts a contact note summarising the call (status, duration,
 *       summary, qualified flag) and bumps the "Callora Status" custom
 *       field. Idempotent via GhlSyncEvent dedupe on (callLogId, eventType).
 *
 *   pushBooking(orgId, bookingId)
 *     - Creates a GHL calendar appointment from a CalendarBooking
 *       (Wave F2) so the rep sees it inside GHL too. No-op if the org
 *       hasn't picked a default calendar yet.
 *
 * All three are safe to call from anywhere; they no-op when the org
 * has no ACTIVE GhlConnection or the relevant toggle is off.
 */

import { customerCall, prisma, logger, reportError, optOutDigits, phonesToBlock, withTrunkZero, type ReadPhone } from "@callora/shared";
import {
  errorCode,
  getContact,
  postContactNote,
  ensureStatusCustomField,
  updateContactCustomField,
  createCalendarEvent,
  getOpportunity,
  upsertOpportunity,
  type GhlContact,
  type GhlOpportunity,
} from "./ghlClient.js";

async function getActiveConnection(organizationId: string) {
  return prisma.ghlConnection.findFirst({
    where: { organizationId, status: "ACTIVE" },
  });
}

async function alreadyPushed(callLogId: string, eventType: string): Promise<boolean> {
  const existing = await prisma.ghlSyncEvent.findFirst({
    where: { internalId: callLogId, eventType, status: "PROCESSED" },
    select: { id: true },
  });
  return !!existing;
}

// ---------------------------------------------------------------------
// IN: ingest a GHL contact
// ---------------------------------------------------------------------

export async function ingestGhlContact(args: {
  organizationId: string;
  ghlContactId: string;
  // Optional pre-fetched payload (from webhook body); skips the API call.
  prefetched?: GhlContact;
}): Promise<{ contactId: string | null }> {
  const conn = await getActiveConnection(args.organizationId);
  if (!conn || !conn.syncContactsIn) return { contactId: null };

  const ev = await prisma.ghlSyncEvent.create({
    data: {
      organizationId: args.organizationId,
      direction: "INBOUND",
      eventType: "contact.upsert",
      externalId: args.ghlContactId,
      status: "QUEUED",
    },
  });

  try {
    const ghl = args.prefetched ?? (await getContact(conn.id, args.ghlContactId));
    if (!ghl) {
      await prisma.ghlSyncEvent.update({
        where: { id: ev.id },
        data: { status: "SKIPPED", errorMessage: "ghl_contact_404", processedAt: new Date() },
      });
      return { contactId: null };
    }
    const phone = (ghl.phone ?? "").trim();
    const email = (ghl.email ?? "").trim().toLowerCase() || null;
    const businessName =
      ghl.companyName ||
      [ghl.firstName, ghl.lastName].filter(Boolean).join(" ").trim() ||
      ghl.name ||
      email ||
      phone ||
      "GHL contact";

    if (!phone) {
      await prisma.ghlSyncEvent.update({
        where: { id: ev.id },
        data: { status: "SKIPPED", errorMessage: "no_phone", processedAt: new Date() },
      });
      return { contactId: null };
    }

    // Try existing by ghlContactId first, then phone.
    let contact = await prisma.contact.findFirst({
      where: { organizationId: args.organizationId, ghlContactId: args.ghlContactId },
    });
    if (!contact) {
      contact = await prisma.contact.findFirst({
        where: { organizationId: args.organizationId, phone },
      });
    }

    const data = {
      businessName,
      phone,
      email: email ?? undefined,
      ghlContactId: args.ghlContactId,
    };
    if (contact) {
      contact = await prisma.contact.update({ where: { id: contact.id }, data });
    } else {
      contact = await prisma.contact.create({
        data: { ...data, organizationId: args.organizationId },
      });
    }

    await prisma.ghlSyncEvent.update({
      where: { id: ev.id },
      data: { status: "PROCESSED", internalId: contact.id, processedAt: new Date() },
    });
    await prisma.ghlConnection.update({
      where: { id: conn.id },
      data: { lastSyncedAt: new Date() },
    });
    return { contactId: contact.id };
  } catch (err) {
    reportError("job", "crm-service", err); // name, code and place only
    await prisma.ghlSyncEvent.update({
      where: { id: ev.id },
      data: { status: "FAILED", errorMessage: errorCode(err), processedAt: new Date() },
    });
    return { contactId: null };
  }
}

/** A linked contact's id at GoHighLevel, unless an old wrong link names another organisation's (CAL-120). */
function ownGhlId(organizationId: string, contact: { organizationId: string; ghlContactId: string | null } | null | undefined) {
  return contact?.organizationId === organizationId ? contact.ghlContactId : null;
}

// ---------------------------------------------------------------------
// OUT: push a CallLog summary as a contact note + status field bump
// ---------------------------------------------------------------------

export async function pushCallLogNote(args: { organizationId: string; callLogId: string }): Promise<void> {
  const conn = await getActiveConnection(args.organizationId);
  if (!conn || !conn.syncCallLogsOut) return;
  if (await alreadyPushed(args.callLogId, "callLog.note")) return;

  const call = await prisma.callLog.findUnique({
    where: { id: args.callLogId },
    include: {
      lead: {
        include: { contact: { select: { id: true, organizationId: true, ghlContactId: true } } },
      },
    },
  });
  if (!call?.lead || call.lead.organizationId !== args.organizationId) return;
  const ghlContactId = ownGhlId(args.organizationId, call.lead.contact);
  if (!ghlContactId) return;

  const ev = await prisma.ghlSyncEvent.create({
    data: {
      organizationId: args.organizationId,
      direction: "OUTBOUND",
      eventType: "callLog.note",
      internalId: args.callLogId,
      externalId: ghlContactId,
      status: "QUEUED",
    },
  });

  try {
    const minutes = Math.round((call.duration ?? 0) / 60);
    const { summary } = customerCall(call);
    const noteBody =
      `Callora AI call — ${call.status} (${minutes}m ${call.duration % 60}s)\n\n` +
      (summary ? `${summary}\n\n` : "") +
      (call.transcript ? `--- Transcript (truncated) ---\n${call.transcript.slice(0, 1500)}` : "");
    await postContactNote({
      connectionId: conn.id,
      contactId: ghlContactId,
      body: noteBody.slice(0, 5000),
    });

    // Status field bump (lazy-create the field once per connection).
    let statusFieldId = conn.statusFieldId;
    if (!statusFieldId) {
      statusFieldId = await ensureStatusCustomField(conn.id, conn.ghlLocationId);
      if (statusFieldId) {
        await prisma.ghlConnection.update({
          where: { id: conn.id },
          data: { statusFieldId },
        });
      }
    }
    if (statusFieldId) {
      try {
        await updateContactCustomField({
          connectionId: conn.id,
          locationId: conn.ghlLocationId,
          contactId: ghlContactId,
          customFieldId: statusFieldId,
          value: call.lead.status ?? call.status ?? "CALLED",
        });
      } catch (err) {
        logger.warn({ err: errorCode(err) }, "[ghlSync] status-field update failed (non-fatal)");
      }
    }

    await prisma.ghlSyncEvent.update({
      where: { id: ev.id },
      data: { status: "PROCESSED", processedAt: new Date() },
    });

    // Wave G3 — opportunistic custom-field sync after every call. Cheap
    // because pushContactCustomFields no-ops when no contactFields map.
    if (call.lead.contact?.id) {
      pushContactCustomFields({ organizationId: args.organizationId, contactId: call.lead.contact.id }).catch(() => {});
    }
  } catch (err) {
    reportError("job", "crm-service", err); // name, code and place only
    await prisma.ghlSyncEvent.update({
      where: { id: ev.id },
      data: { status: "FAILED", errorMessage: errorCode(err), processedAt: new Date() },
    });
  }
}

// ---------------------------------------------------------------------
// OUT: push a CalendarBooking as a GHL appointment
// ---------------------------------------------------------------------

export async function pushBooking(args: { organizationId: string; bookingId: string; calendarId?: string }): Promise<void> {
  const conn = await getActiveConnection(args.organizationId);
  if (!conn || !conn.syncBookingsOut) return;
  if (await alreadyPushed(args.bookingId, "booking.event")) return;

  const booking = await prisma.calendarBooking.findUnique({
    where: { id: args.bookingId },
  });
  if (!booking || booking.organizationId !== args.organizationId) return;

  let ghlContactId: string | null = null;
  if (booking.contactId) {
    const c = await prisma.contact.findUnique({
      where: { id: booking.contactId },
      select: { organizationId: true, ghlContactId: true },
    });
    ghlContactId = ownGhlId(args.organizationId, c);
  }
  if (!ghlContactId) return; // nothing to attach to in GHL

  const calendarId = args.calendarId
    ?? ((conn.fieldMapJson as { defaultCalendarId?: string } | null)?.defaultCalendarId);
  if (!calendarId) return; // org hasn't picked a calendar

  const ev = await prisma.ghlSyncEvent.create({
    data: {
      organizationId: args.organizationId,
      direction: "OUTBOUND",
      eventType: "booking.event",
      internalId: args.bookingId,
      externalId: ghlContactId,
      status: "QUEUED",
    },
  });

  try {
    const created = await createCalendarEvent(conn.id, {
      calendarId,
      locationId: conn.ghlLocationId,
      contactId: ghlContactId,
      startTime: booking.startAt.toISOString(),
      endTime: booking.endAt.toISOString(),
      title: "Callora AI booked meeting",
      appointmentStatus: "confirmed",
      notes: booking.notes ?? undefined,
    });
    await prisma.calendarBooking.update({
      where: { id: booking.id },
      data: {
        externalProvider: booking.externalProvider ?? "GHL",
        externalEventId: created?.id ?? booking.externalEventId,
        syncStatus: "SYNCED",
      },
    });
    await prisma.ghlSyncEvent.update({
      where: { id: ev.id },
      data: { status: "PROCESSED", processedAt: new Date() },
    });
  } catch (err) {
    reportError("job", "crm-service", err); // name, code and place only
    await prisma.calendarBooking.update({
      where: { id: booking.id },
      data: { syncStatus: "ERROR", syncError: errorCode(err) },
    });
    await prisma.ghlSyncEvent.update({
      where: { id: ev.id },
      data: { status: "FAILED", errorMessage: errorCode(err), processedAt: new Date() },
    });
  }
}

// ---------------------------------------------------------------------
// Wave G2 — Opportunity ↔ Deal bidirectional sync
// ---------------------------------------------------------------------

interface FieldMap {
  defaultCalendarId?: string | null;
  defaultPipelineId?: string | null;
  stageMap?: Record<string, string>;        // Callora stage → GHL stage id
  reverseStageMap?: Record<string, string>; // GHL stage id → Callora stage
  contactFields?: Record<string, string>;   // GHL custom field id → Callora Lead/Contact field
}

function readFieldMap(json: unknown): FieldMap {
  return (json as FieldMap | null) ?? {};
}

export async function ingestGhlOpportunity(args: {
  organizationId: string;
  ghlOpportunityId: string;
  prefetched?: GhlOpportunity;
}): Promise<{ dealId: string | null }> {
  const conn = await getActiveConnection(args.organizationId);
  if (!conn) return { dealId: null };

  const ev = await prisma.ghlSyncEvent.create({
    data: {
      organizationId: args.organizationId,
      direction: "INBOUND",
      eventType: "opportunity.upsert",
      externalId: args.ghlOpportunityId,
      status: "QUEUED",
    },
  });

  try {
    const opp = args.prefetched ?? (await getOpportunity(conn.id, args.ghlOpportunityId));
    if (!opp) {
      await prisma.ghlSyncEvent.update({
        where: { id: ev.id },
        data: { status: "SKIPPED", errorMessage: "ghl_opp_404", processedAt: new Date() },
      });
      return { dealId: null };
    }

    const fm = readFieldMap(conn.fieldMapJson);
    const calloraStage = fm.reverseStageMap?.[opp.pipelineStageId] ?? "PROSPECT";

    let deal = await prisma.deal.findFirst({
      where: { organizationId: args.organizationId, ghlOpportunityId: opp.id },
    });
    let contactId: string | null = null;
    if (opp.contactId) {
      const c = await prisma.contact.findFirst({
        where: { organizationId: args.organizationId, ghlContactId: opp.contactId },
        select: { id: true },
      });
      contactId = c?.id ?? null;
    }
    if (!deal && contactId) {
      deal = await prisma.deal.findFirst({
        where: { organizationId: args.organizationId, contactId, ghlOpportunityId: null },
      });
    }
    if (!deal && !contactId) {
      await prisma.ghlSyncEvent.update({
        where: { id: ev.id },
        data: { status: "SKIPPED", errorMessage: "no_callora_contact", processedAt: new Date() },
      });
      return { dealId: null };
    }

    const data = {
      title: opp.name,
      stage: calloraStage,
      value: opp.monetaryValue ?? null,
      ghlOpportunityId: opp.id,
      ghlPipelineId: opp.pipelineId,
      ghlPipelineStageId: opp.pipelineStageId,
    };
    if (deal) {
      deal = await prisma.deal.update({ where: { id: deal.id }, data });
    } else if (contactId) {
      deal = await prisma.deal.create({
        data: { ...data, contactId, organizationId: args.organizationId },
      });
    }

    await prisma.ghlSyncEvent.update({
      where: { id: ev.id },
      data: { status: "PROCESSED", internalId: deal?.id ?? null, processedAt: new Date() },
    });
    return { dealId: deal?.id ?? null };
  } catch (err) {
    reportError("job", "crm-service", err); // name, code and place only
    await prisma.ghlSyncEvent.update({
      where: { id: ev.id },
      data: { status: "FAILED", errorMessage: errorCode(err), processedAt: new Date() },
    });
    return { dealId: null };
  }
}

export async function pushDeal(args: { organizationId: string; dealId: string }): Promise<void> {
  const conn = await getActiveConnection(args.organizationId);
  if (!conn) return;
  const fm = readFieldMap(conn.fieldMapJson);
  const pipelineId = fm.defaultPipelineId;
  if (!pipelineId) return;

  const deal = await prisma.deal.findUnique({
    where: { id: args.dealId },
    include: { contact: { select: { organizationId: true, ghlContactId: true } } },
  });
  if (!deal || deal.organizationId !== args.organizationId) return;
  const ghlContactId = ownGhlId(args.organizationId, deal.contact);
  if (!ghlContactId) return;

  const stageId = fm.stageMap?.[deal.stage];
  if (!stageId) return;

  const ev = await prisma.ghlSyncEvent.create({
    data: {
      organizationId: args.organizationId,
      direction: "OUTBOUND",
      eventType: "opportunity.upsert",
      internalId: args.dealId,
      externalId: deal.ghlOpportunityId ?? null,
      status: "QUEUED",
    },
  });
  try {
    const ghlStatus = deal.stage === "WON" ? "won" : deal.stage === "LOST" ? "lost" : "open";
    const created = await upsertOpportunity({
      connectionId: conn.id,
      locationId: conn.ghlLocationId,
      pipelineId,
      pipelineStageId: stageId,
      contactId: ghlContactId,
      name: deal.title,
      monetaryValue: deal.value ?? undefined,
      status: ghlStatus,
      opportunityId: deal.ghlOpportunityId ?? undefined,
    });
    if (created && !deal.ghlOpportunityId) {
      await prisma.deal.update({
        where: { id: deal.id },
        data: {
          ghlOpportunityId: created.id,
          ghlPipelineId: pipelineId,
          ghlPipelineStageId: stageId,
        },
      });
    }
    await prisma.ghlSyncEvent.update({
      where: { id: ev.id },
      data: { status: "PROCESSED", externalId: created?.id ?? deal.ghlOpportunityId, processedAt: new Date() },
    });
  } catch (err) {
    reportError("job", "crm-service", err); // name, code and place only
    await prisma.ghlSyncEvent.update({
      where: { id: ev.id },
      data: { status: "FAILED", errorMessage: errorCode(err), processedAt: new Date() },
    });
  }
}

// ---------------------------------------------------------------------
// Wave G2 — Inbound reply propagation (SMS/Email)
// ---------------------------------------------------------------------

/**
 * Active recipients whose number, as someone typed it, is this one (CAL-097).
 * The database picks by digits, as for the Blacklist: an organisation can have
 * tens of thousands. That also finds numbers that only end the same.
 */
async function recipientsByPhone(organizationId: string, phone: ReadPhone): Promise<string[]> {
  const rows = await prisma.$queryRaw<{ id: string; phone: string }[]>`
    SELECT r."id", r."phone" FROM "OutreachRecipient" r
    JOIN "OutreachSequence" s ON s."id" = r."sequenceId"
    WHERE r."organizationId" = ${organizationId}
      AND r."status" IN ('ACTIVE', 'PENDING')
      AND s."stopOnReply"
      AND position(${optOutDigits(phone)} in replace(
        regexp_replace(normalize(left(r."phone", 256), NFKC), '[^0-9]+', '', 'g'),
        ${withTrunkZero(phone)}, ${phone.e164.slice(1)})) > 0`;
  return rows
    .filter((row: { phone: string }) => {
      const read = phonesToBlock(row.phone);
      return "phones" in read && read.phones.some((p) => p.e164 === phone.e164);
    })
    .map((row: { id: string }) => row.id);
}

export async function handleInboundMessage(args: {
  organizationId: string;
  ghlContactId: string;
  channel: string;
  body?: string;
}): Promise<{ stopped: number }> {
  const conn = await getActiveConnection(args.organizationId);
  if (!conn) return { stopped: 0 };

  const contact = await prisma.contact.findFirst({
    where: { organizationId: args.organizationId, ghlContactId: args.ghlContactId },
    select: { id: true, phone: true, email: true },
  });
  if (!contact) return { stopped: 0 };

  const email = contact.email?.trim().toLowerCase() || null;
  const phone = contact.phone?.trim() || null;
  if (!email && !phone) return { stopped: 0 };

  // The same text, also if no number can be read from it, and the same number.
  const same = await prisma.outreachRecipient.findMany({
    where: {
      organizationId: args.organizationId,
      status: { in: ["ACTIVE", "PENDING"] },
      OR: [...(email ? [{ email }] : []), ...(phone ? [{ phone }] : [])],
      sequence: { stopOnReply: true },
    },
    select: { id: true },
  });
  const found = new Set<string>(same.map((r: { id: string }) => r.id));
  const read = phonesToBlock(phone);
  for (const number of "phones" in read ? read.phones : []) {
    for (const id of await recipientsByPhone(args.organizationId, number)) found.add(id);
  }
  const recipients = [...found];
  if (!recipients.length) return { stopped: 0 };

  await prisma.outreachRecipient.updateMany({
    where: { id: { in: recipients } },
    data: { status: "REPLIED" },
  });
  await prisma.ghlSyncEvent.create({
    data: {
      organizationId: args.organizationId,
      direction: "INBOUND",
      eventType: `inbound.${args.channel.toLowerCase()}`,
      externalId: args.ghlContactId,
      status: "PROCESSED",
      processedAt: new Date(),
      payloadJson: { stopped: recipients.length, body: args.body?.slice(0, 500) } as never,
    },
  });
  return { stopped: recipients.length };
}

// ---------------------------------------------------------------------
// Wave G3 — Push Callora Note → GHL contact note
// ---------------------------------------------------------------------

export async function pushNote(args: { organizationId: string; noteId: string }): Promise<void> {
  const conn = await getActiveConnection(args.organizationId);
  if (!conn) return;
  if (await alreadyPushed(args.noteId, "note.upsert")) return;

  const note = await prisma.note.findUnique({
    where: { id: args.noteId },
    include: {
      contact: { select: { organizationId: true, ghlContactId: true } },
      lead: { select: { contact: { select: { organizationId: true, ghlContactId: true } } } },
    },
  });
  if (!note || note.organizationId !== args.organizationId) return;
  const ghlContactId = ownGhlId(args.organizationId, note.contact) ?? ownGhlId(args.organizationId, note.lead?.contact);
  if (!ghlContactId) return;

  const ev = await prisma.ghlSyncEvent.create({
    data: {
      organizationId: args.organizationId,
      direction: "OUTBOUND",
      eventType: "note.upsert",
      internalId: args.noteId,
      externalId: ghlContactId,
      status: "QUEUED",
    },
  });
  try {
    const prefix = note.type && note.type !== "NOTE" ? `[${note.type}] ` : "";
    await postContactNote({
      connectionId: conn.id,
      contactId: ghlContactId,
      body: (prefix + (note.content ?? "")).slice(0, 5000),
    });
    await prisma.ghlSyncEvent.update({
      where: { id: ev.id },
      data: { status: "PROCESSED", processedAt: new Date() },
    });
  } catch (err) {
    reportError("job", "crm-service", err); // name, code and place only
    await prisma.ghlSyncEvent.update({
      where: { id: ev.id },
      data: { status: "FAILED", errorMessage: errorCode(err), processedAt: new Date() },
    });
  }
}

// ---------------------------------------------------------------------
// Wave G3 — Push Callora enrichment + score to mapped GHL custom fields
//
// fieldMapJson.contactFields shape: { "<ghlCustomFieldId>": "<calloraKey>" }
// Supported calloraKey values:
//   "lead.score"        → numeric 0..100 from Wave F1 scorer
//   "lead.scoreReason"  → string
//   "lead.industry"     → string
//   "lead.bestCallTime" → "Tue 10:00" formatted from F1 best-time
//   "contact.tags"      → comma-joined tags
// ---------------------------------------------------------------------

export async function pushContactCustomFields(args: { organizationId: string; contactId: string }): Promise<void> {
  const conn = await getActiveConnection(args.organizationId);
  if (!conn) return;
  const fm = readFieldMap(conn.fieldMapJson);
  const map = fm.contactFields ?? {};
  if (!Object.keys(map).length) return;

  const contact = await prisma.contact.findUnique({
    where: { id: args.contactId },
    include: {
      leads: {
        where: { organizationId: args.organizationId },
        orderBy: { updatedAt: "desc" },
        take: 1,
        select: { score: true, scoreReason: true, industry: true, bestCallHourLocal: true, bestCallDow: true },
      },
    },
  });
  if (!contact || contact.organizationId !== args.organizationId || !contact.ghlContactId) return;

  const lead = contact.leads[0];
  const dow = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
  const values: Array<{ id: string; value: string }> = [];
  for (const [ghlFieldId, key] of Object.entries(map)) {
    let v: string | null = null;
    if (key === "lead.score" && lead?.score !== null && lead?.score !== undefined) v = String(lead.score);
    else if (key === "lead.scoreReason") v = lead?.scoreReason ?? null;
    else if (key === "lead.industry") v = lead?.industry ?? null;
    else if (key === "lead.bestCallTime" && lead?.bestCallHourLocal !== null && lead?.bestCallHourLocal !== undefined && lead?.bestCallDow) {
      v = `${dow[(lead.bestCallDow ?? 1) - 1]} ${String(lead.bestCallHourLocal).padStart(2, "0")}:00`;
    } else if (key === "contact.tags") v = (contact.tags ?? []).join(", ");
    if (v !== null) values.push({ id: ghlFieldId, value: v });
  }
  if (!values.length) return;

  const ev = await prisma.ghlSyncEvent.create({
    data: {
      organizationId: args.organizationId,
      direction: "OUTBOUND",
      eventType: "contact.customFields",
      internalId: args.contactId,
      externalId: contact.ghlContactId,
      status: "QUEUED",
    },
  });
  try {
    for (const v of values) {
      await updateContactCustomField({
        connectionId: conn.id,
        locationId: conn.ghlLocationId,
        contactId: contact.ghlContactId!,
        customFieldId: v.id,
        value: v.value,
      });
    }
    await prisma.ghlSyncEvent.update({
      where: { id: ev.id },
      data: { status: "PROCESSED", processedAt: new Date(), payloadJson: { count: values.length } as never },
    });
  } catch (err) {
    reportError("job", "crm-service", err); // name, code and place only
    await prisma.ghlSyncEvent.update({
      where: { id: ev.id },
      data: { status: "FAILED", errorMessage: errorCode(err), processedAt: new Date() },
    });
  }
}

// ---------------------------------------------------------------------
// Wave G3 — Bulk historical contact import
//
// Paginated pull from /contacts/?locationId=...&limit=100 with cursor
// follow-through. Throttled to ~5 req/sec (well under GHL's 100 req/10s
// per location). Caller passes a maxPages cap to bound runtime.
// ---------------------------------------------------------------------

interface BulkImportSummary {
  pages: number;
  fetched: number;
  upserted: number;
  skipped: number;
  errors: number;
  nextCursor: string | null;
}

export async function bulkImportContacts(args: {
  organizationId: string;
  startCursor?: string | null;
  maxPages?: number;
}): Promise<BulkImportSummary> {
  const conn = await getActiveConnection(args.organizationId);
  if (!conn) return { pages: 0, fetched: 0, upserted: 0, skipped: 0, errors: 0, nextCursor: null };
  const maxPages = Math.min(args.maxPages ?? 20, 100);

  const summary: BulkImportSummary = { pages: 0, fetched: 0, upserted: 0, skipped: 0, errors: 0, nextCursor: null };
  let cursor = args.startCursor ?? null;
  const { listContacts } = await import("./ghlClient.js");

  for (let p = 0; p < maxPages; p++) {
    const page = await listContacts({ connectionId: conn.id, locationId: conn.ghlLocationId, startAfter: cursor, limit: 100 });
    summary.pages++;
    summary.fetched += page.contacts.length;
    for (const c of page.contacts) {
      const r = await ingestGhlContact({
        organizationId: args.organizationId,
        ghlContactId: c.id,
        prefetched: c,
      });
      if (r.contactId) summary.upserted++;
      else summary.skipped++;
    }
    cursor = page.nextStartAfter ?? null;
    summary.nextCursor = cursor;
    if (!cursor) break;
    // ~5 req/sec
    await new Promise((r) => setTimeout(r, 200));
  }
  await prisma.ghlSyncEvent.create({
    data: {
      organizationId: args.organizationId,
      direction: "INBOUND",
      eventType: "contacts.bulk-import",
      status: "PROCESSED",
      processedAt: new Date(),
      payloadJson: summary as never,
    },
  });
  return summary;
}

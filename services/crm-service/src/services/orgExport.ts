/**
 * The contents of GET /api/privacy/export, a piece at a time (CAL-070).
 *
 * Rows are read and written one page at a time, so memory use does not grow
 * with the organisation: this process also serves every other customer.
 * `organizationId` must come from the verified login token.
 */
import { CUSTOMER_CALL_FIELDS, prisma } from "@callora/shared";

export const EXPORT_PAGE_SIZE = 250;
/** Call rows carry whole transcripts. */
export const EXPORT_CALL_PAGE_SIZE = 50;
/** Per entity. If hit, the entity records `_truncated: true`. */
export const EXPORT_ENTITY_CAP = 100_000;
const TRANSCRIPT_CAP = 5_000;

type Row = { id: string };
type ReadPage = (organizationId: string, afterId: string) => Promise<Row[]>;

const page = { orderBy: { id: "asc" as const }, take: EXPORT_PAGE_SIZE };
// Read by the shared client's soft-delete extension, and not part of Prisma's
// types: the customer has a right to data we kept around.
const includeDeleted: object = { _includeDeleted: true };

const ENTITIES: Record<string, ReadPage> = {
  users: (organizationId, afterId) =>
    prisma.user.findMany({
      where: { organizationId, id: { gt: afterId } },
      select: {
        id: true,
        email: true,
        name: true,
        role: true,
        emailVerified: true,
        optionalEmailsOffAt: true,
        createdAt: true,
        updatedAt: true,
        deletedAt: true,
      },
      ...page,
      ...includeDeleted,
    }),
  invitations: (organizationId, afterId) =>
    prisma.teamInvitation.findMany({
      where: { organizationId, id: { gt: afterId } },
      // Not the hash of the link.
      select: { id: true, email: true, role: true, invitedById: true, expiresAt: true, createdAt: true },
      ...page,
    }),
  contacts: (organizationId, afterId) =>
    prisma.contact.findMany({ where: { organizationId, id: { gt: afterId } }, ...page, ...includeDeleted }),
  leads: (organizationId, afterId) =>
    prisma.lead.findMany({ where: { organizationId, id: { gt: afterId } }, ...page, ...includeDeleted }),
  deals: (organizationId, afterId) =>
    prisma.deal.findMany({ where: { organizationId, id: { gt: afterId } }, ...page, ...includeDeleted }),
  tasks: (organizationId, afterId) =>
    prisma.task.findMany({ where: { organizationId, id: { gt: afterId } }, ...page, ...includeDeleted }),
  notes: (organizationId, afterId) =>
    prisma.note.findMany({ where: { organizationId, id: { gt: afterId } }, ...page, ...includeDeleted }),
  campaigns: (organizationId, afterId) =>
    prisma.campaign.findMany({ where: { organizationId, id: { gt: afterId } }, ...page, ...includeDeleted }),
  callLogs: async (organizationId, afterId) => {
    const calls: (Row & { transcript: string | null })[] = await prisma.callLog.findMany({
      where: { lead: { organizationId }, id: { gt: afterId } },
      ...page,
      take: EXPORT_CALL_PAGE_SIZE,
      ...includeDeleted,
      select: CUSTOMER_CALL_FIELDS,
    });
    return calls.map((call) => ({
      ...call,
      transcript:
        call.transcript && call.transcript.length > TRANSCRIPT_CAP
          ? call.transcript.slice(0, TRANSCRIPT_CAP) + "…[truncated]"
          : call.transcript,
    }));
  },
  emailLogs: (organizationId, afterId) =>
    prisma.emailLog.findMany({ where: { organizationId, id: { gt: afterId } }, ...page }),
  contactAttempts: (organizationId, afterId) =>
    prisma.contactAttempt.findMany({ where: { organizationId, id: { gt: afterId } }, ...page }),
  blacklist: (organizationId, afterId) =>
    prisma.blacklist.findMany({ where: { organizationId, id: { gt: afterId } }, ...page, ...includeDeleted }),
};

export const EXPORTED_ENTITIES = Object.keys(ENTITIES);

// Each running export holds a page of rows in memory.
const MAX_RUNNING = 3;
const running = new Set<string>();

/** False if this organisation, or this process, already has enough exports running. */
export function startExport(organizationId: string): boolean {
  if (running.has(organizationId) || running.size >= MAX_RUNNING) return false;
  running.add(organizationId);
  return true;
}

export function endExport(organizationId: string): void {
  running.delete(organizationId);
}

/** One JSON object: the fields of `head`, then every entity. */
export async function* exportJson(
  organizationId: string,
  head: Record<string, unknown>
): AsyncGenerator<string> {
  // Without its closing brace. `head` is never empty.
  yield JSON.stringify(head).slice(0, -1);

  for (const [name, readPage] of Object.entries(ENTITIES)) {
    yield `,${JSON.stringify(name)}:{"_entity":${JSON.stringify(name)},"items":[`;
    const pageSize = name === "callLogs" ? EXPORT_CALL_PAGE_SIZE : EXPORT_PAGE_SIZE;
    let count = 0;
    let truncated = false;
    let afterId = "";
    for (;;) {
      const rows = await readPage(organizationId, afterId);
      const kept = rows.slice(0, EXPORT_ENTITY_CAP - count);
      truncated = kept.length < rows.length;
      if (kept.length > 0) {
        yield (count > 0 ? "," : "") + kept.map((row) => JSON.stringify(row)).join(",");
        count += kept.length;
      }
      if (truncated || rows.length < pageSize) break;
      afterId = rows[rows.length - 1].id;
    }
    yield `],"_count":${count},"_truncated":${truncated}}`;
  }
  yield "}";
}

/**
 * The contents of GET /api/privacy/export, a piece at a time (CAL-070).
 *
 * Rows are read and written one page at a time, so memory use does not grow
 * with the organisation: this process also serves every other customer.
 * `organizationId` must come from the verified login token.
 */
import { prisma } from "@callora/shared";

/** Call rows carry whole transcripts, so pages are small. */
export const EXPORT_PAGE_SIZE = 250;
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
        createdAt: true,
        updatedAt: true,
      },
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
      ...includeDeleted,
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
  blacklist: (organizationId, afterId) =>
    prisma.blacklist.findMany({ where: { organizationId, id: { gt: afterId } }, ...page, ...includeDeleted }),
};

export const EXPORTED_ENTITIES = Object.keys(ENTITIES);

/** One JSON object: the fields of `head`, then every entity. */
export async function* exportJson(
  organizationId: string,
  head: Record<string, unknown>
): AsyncGenerator<string> {
  // Without its closing brace. `head` is never empty.
  yield JSON.stringify(head).slice(0, -1);

  for (const [name, readPage] of Object.entries(ENTITIES)) {
    yield `,${JSON.stringify(name)}:{"_entity":${JSON.stringify(name)},"items":[`;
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
      if (truncated || rows.length < EXPORT_PAGE_SIZE) break;
      afterId = rows[rows.length - 1].id;
    }
    yield `],"_count":${count},"_truncated":${truncated}}`;
  }
  yield "}";
}

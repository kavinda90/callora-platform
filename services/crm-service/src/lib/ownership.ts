import { prisma } from "@callora/shared";

export interface References {
  contactId?: unknown;
  leadId?: unknown;
  assignedToId?: unknown;
}

/**
 * True when every ID given belongs to the organisation (CAL-103). Absent and
 * null mean "no link". Anything but a string is refused: Prisma would read
 * `{ set: "<id>" }` as an update operation. `findUnique` also finds soft-deleted
 * rows, so this checks ownership only, except that nobody who was removed from the
 * team gets new work (CAL-259).
 */
export async function ownsReferences(organizationId: string, refs: References): Promise<boolean> {
  const owns = async (
    id: unknown,
    find: (where: { id: string; organizationId: string }) => Promise<unknown>,
  ): Promise<boolean> => {
    if (id === undefined || id === null) return true;
    return typeof id === "string" && !!(await find({ id, organizationId }));
  };
  const select = { id: true } as const;
  const results = await Promise.all([
    owns(refs.contactId, (where) => prisma.contact.findUnique({ where, select })),
    owns(refs.leadId, (where) => prisma.lead.findUnique({ where, select })),
    owns(refs.assignedToId, (where) => prisma.user.findUnique({ where: { ...where, deletedAt: null }, select })),
  ]);
  return results.every(Boolean);
}

type Linked = { organizationId: string } | null;

/** A linked row for an answer: null if it belongs to someone else, else without its organisation. */
function own(organizationId: string, row: Linked) {
  if (!row || row.organizationId !== organizationId) return null;
  const { organizationId: _own, ...rest } = row;
  return rest;
}

/**
 * Hides linked rows of another organisation, which links stored before CAL-103
 * can still name (CAL-120). Select their `organizationId` with them.
 */
export function ownLinks(organizationId: string, row: { contact?: Linked; assignedTo?: Linked }) {
  return {
    ...row,
    ...("contact" in row && { contact: own(organizationId, row.contact ?? null) }),
    ...("assignedTo" in row && { assignedTo: own(organizationId, row.assignedTo ?? null) }),
  };
}

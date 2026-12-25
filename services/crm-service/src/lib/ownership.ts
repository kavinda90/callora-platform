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
 * rows, so this checks ownership only.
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
    owns(refs.assignedToId, (where) => prisma.user.findUnique({ where, select })),
  ]);
  return results.every(Boolean);
}

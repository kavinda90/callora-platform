import { prisma } from "@callora/shared";

/**
 * True when every contact and lead linked to these recipients belongs to the
 * organisation (CAL-103). An ID that doesn't exist counts as not owned.
 */
export async function ownsRecipientLinks(
  organizationId: string,
  recipients: ReadonlyArray<{ contactId?: string | null; leadId?: string | null }>,
): Promise<boolean> {
  const distinct = (ids: Array<string | null | undefined>): string[] =>
    Array.from(new Set(ids.filter((id): id is string => !!id)));
  const contactIds = distinct(recipients.map((r) => r.contactId));
  const leadIds = distinct(recipients.map((r) => r.leadId));

  // Naming `deletedAt` turns the soft-delete filter off: this checks ownership only.
  if (contactIds.length) {
    const own = await prisma.contact.count({
      where: { id: { in: contactIds }, organizationId, deletedAt: undefined },
    });
    if (own !== contactIds.length) return false;
  }
  if (leadIds.length) {
    const own = await prisma.lead.count({
      where: { id: { in: leadIds }, organizationId, deletedAt: undefined },
    });
    if (own !== leadIds.length) return false;
  }
  return true;
}

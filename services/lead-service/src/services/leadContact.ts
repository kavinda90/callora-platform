import { describeVendorError, isOrgClosed, logger, oldPhoneForms, parsePhone, phoneKey, prisma } from "@callora/shared";

/**
 * A qualified lead becomes a contact of the customer, or is linked to the one
 * with its number (CAL-281, D-033). An existing contact isn't changed. No email,
 * call or automation starts here. Never throws: the verdict is already saved.
 */
export async function linkContact(leadId: string, organizationId: string): Promise<void> {
  try {
    const lead = await prisma.lead.findFirst({
      where: { id: leadId, organizationId },
      select: { businessName: true, phone: true, address: true, contactId: true, campaign: { select: { name: true } } },
    });
    // A demo call is made to the customer's own phone.
    if (!lead || lead.contactId || lead.campaign?.name === "__DEMO__") return;
    const number = parsePhone(lead.phone);
    if ("problem" in number) return;

    // Every way this number may be stored that isn't another number too.
    const phone = { in: [...new Set([number.e164, ...oldPhoneForms(number).filter((form) => phoneKey(form) === number.e164)])] };
    const find = () =>
      prisma.contact.findFirst({ where: { organizationId, phone }, orderBy: { createdAt: "asc" }, select: { id: true, deletedAt: true } });

    let contact = await find();
    if (!contact) {
      // Deleted while Gemini answered: nothing new is stored (CAL-070).
      if (await isOrgClosed(organizationId)) return;
      try {
        contact = await prisma.contact.create({
          data: { organizationId, businessName: lead.businessName, phone: number.e164, address: lead.address },
          select: { id: true, deletedAt: true },
        });
      } catch (err: unknown) {
        // Added by another request meanwhile.
        if ((err as { code?: unknown }).code !== "P2002") throw err;
        contact = await find();
      }
    }
    if (!contact || contact.deletedAt) return;
    // A link made meanwhile stays.
    await prisma.lead.updateMany({ where: { id: leadId, organizationId, contactId: null }, data: { contactId: contact.id } });
  } catch (err: unknown) {
    // No name, number or error text: Prisma's can repeat the values.
    logger.error({ organizationId, leadId, code: describeVendorError(err).code }, "[lead-service] qualified lead has no contact");
  }
}

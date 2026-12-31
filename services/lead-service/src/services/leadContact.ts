import { randomUUID } from "node:crypto";
import { describeVendorError, isOrgClosed, logger, parsePhone, phoneKey, prisma } from "@callora/shared";

/**
 * A qualified lead becomes a contact of the customer, or is linked to the one
 * with its number (CAL-281, D-033). An existing contact isn't changed. No email,
 * call or automation starts here. Never throws: the verdict is already saved.
 */
export async function linkContact(leadId: string, organizationId: string): Promise<void> {
  // Not for someone who has opted out since the verdict.
  const where = { id: leadId, organizationId, contactId: null, status: "QUALIFIED", doNotCall: false };
  try {
    const lead = await prisma.lead.findFirst({
      where,
      select: { businessName: true, phone: true, address: true, campaign: { select: { name: true } } },
    });
    // A demo call is made to the customer's own phone.
    if (!lead || lead.campaign?.name === "__DEMO__") return;
    const number = parsePhone(lead.phone);
    if ("problem" in number) return;

    // However it is written. The last two digits only narrow down what is read.
    const find = async () => {
      const similar = await prisma.contact.findMany({
        where: { organizationId, phone: { endsWith: number.e164.slice(-2) } },
        orderBy: { createdAt: "asc" },
        select: { id: true, phone: true, deletedAt: true },
      });
      return similar.find((c: { phone: string }) => phoneKey(c.phone) === number.e164);
    };

    let contact = await find();
    if (!contact) {
      // Deleted while Gemini answered: nothing new is stored (CAL-070).
      if (await isOrgClosed(organizationId)) return;
      try {
        contact = await prisma.contact.create({
          data: { organizationId, businessName: lead.businessName, phone: number.e164, address: lead.address },
          select: { id: true, phone: true, deletedAt: true },
        });
      } catch (err: unknown) {
        // Added by another request meanwhile.
        if ((err as { code?: unknown }).code !== "P2002") throw err;
        contact = await find();
      }
    }
    if (!contact || contact.deletedAt) return;
    // A link made meanwhile stays.
    const { count } = await prisma.lead.updateMany({ where, data: { contactId: contact.id } });
    if (count) await addBookedDeals(leadId, organizationId, contact.id, lead.businessName);
  } catch (err: unknown) {
    // No name, number or error text: Prisma's can repeat the values.
    logger.error({ organizationId, leadId, code: describeVendorError(err).code }, "[lead-service] qualified lead has no contact");
  }
}

/**
 * A deal needs a contact, so a meeting booked in a lead's first call has none
 * until now (CAL-230). The same deal as calling-service makes for a known contact.
 */
async function addBookedDeals(leadId: string, organizationId: string, contactId: string, businessName: string): Promise<void> {
  const open = { leadId, organizationId, dealId: null, status: "CONFIRMED" };
  const bookings: { id: string; startAt: Date }[] = await prisma.calendarBooking.findMany({
    where: open,
    select: { id: true, startAt: true },
  });
  for (const booking of bookings) {
    const dealId = randomUUID();
    try {
      await prisma.$transaction(async (tx: Pick<typeof prisma, "$queryRaw" | "calendarBooking" | "deal">) => {
        // A deletion that starts now waits for the deal, and then removes it.
        const org = await tx.$queryRaw<unknown[]>`
          SELECT "id" FROM "Organization" WHERE "id" = ${organizationId} AND "gdprDeletedAt" IS NULL FOR SHARE`;
        if (!org.length) return;
        // The claim: of two requests, one finds the booking without a deal.
        const { count } = await tx.calendarBooking.updateMany({ where: { ...open, id: booking.id }, data: { contactId, dealId } });
        if (!count) return;
        await tx.deal.create({
          data: {
            id: dealId,
            organizationId,
            title: `AI booked — ${businessName}`,
            stage: "QUALIFIED",
            contactId,
            notes: `Booked at ${booking.startAt.toISOString()} by AI cold call.`,
          },
        });
      });
    } catch (err: unknown) {
      logger.error({ organizationId, leadId, bookingId: booking.id, code: describeVendorError(err).code }, "[lead-service] booked meeting has no deal");
    }
  }
}

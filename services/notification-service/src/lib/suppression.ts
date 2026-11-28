import { prisma } from "@callora/shared";

/**
 * Add or refresh an email suppression. `organizationId: null` is a global row.
 *
 * Prisma rejects null inside a compound-unique `where`, so global rows are
 * looked up with findFirst and then written by id. The null filter must stay
 * explicit: `undefined` would match (and overwrite) another org's row.
 */
export async function upsertSuppression(args: {
  email: string;
  organizationId: string | null;
  reason: string;
  source: string;
}): Promise<void> {
  const { organizationId, reason, source } = args;
  const email = args.email.toLowerCase();

  if (organizationId !== null) {
    await prisma.emailSuppression.upsert({
      where: { email_organizationId: { email, organizationId } },
      update: { reason, source },
      create: { email, organizationId, reason, source },
    });
    return;
  }

  const existing = await prisma.emailSuppression.findFirst({
    where: { email, organizationId: null },
  });
  if (existing) {
    await prisma.emailSuppression.update({ where: { id: existing.id }, data: { reason, source } });
    return;
  }
  await prisma.emailSuppression.create({ data: { email, organizationId: null, reason, source } });
}

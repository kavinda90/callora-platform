/**
 * The end of what a deletion keeps for a set time (D-033). For deleted customers
 * only: nothing here touches the records of one that is still there.
 *
 *   email log                                    12 months
 *   proof of consent, with the phone number      5 years after the deletion
 *   audit log, payments, usage                   7 years
 *
 * Opt-outs and each call's time, length and outcome have no end.
 */
import { rawPrisma } from "@callora/shared";

const DAY_MS = 86_400_000;

const monthsBefore = (now: Date, months: number): Date => {
  const at = new Date(now);
  at.setUTCMonth(at.getUTCMonth() - months);
  return at;
};

export async function eraseExpired(now = new Date()): Promise<number> {
  // Written once the data is erased; a deletion that was only asked for has none.
  const deletions = await rawPrisma.auditLog.findMany({
    where: { action: "GDPR_DELETE", organizationId: { not: null } },
    select: { organizationId: true, createdAt: true },
  });
  const oneYear = monthsBefore(now, 12);
  const fiveYears = monthsBefore(now, 5 * 12);
  const sevenYears = monthsBefore(now, 7 * 12);

  let organizations = 0;
  for (const { organizationId, createdAt } of deletions) {
    if (!organizationId) continue;
    const marked = await rawPrisma.organization.count({ where: { id: organizationId, gdprDeletedAt: { not: null } } });
    if (!marked) continue;
    organizations++;

    await rawPrisma.emailLog.deleteMany({ where: { organizationId, createdAt: { lt: oneYear } } });
    if (createdAt < fiveYears) {
      // Someone who opted out as well keeps the number: that has no end.
      await rawPrisma.lead.updateMany({
        where: { organizationId, consentGiven: true, doNotCall: false },
        data: { phone: null },
      });
      await rawPrisma.lead.updateMany({
        where: { organizationId, consentGiven: true },
        data: { consentGiven: false, consentTimestamp: null, consentSource: null, consentIpAddress: null },
      });
    }
    await rawPrisma.creditTransaction.deleteMany({ where: { organizationId, createdAt: { lt: sevenYears } } });
    await rawPrisma.dunningState.deleteMany({ where: { organizationId, createdAt: { lt: sevenYears } } });
    await rawPrisma.usageRecord.deleteMany({ where: { organizationId, periodEnd: { lt: sevenYears } } });
    await rawPrisma.auditLog.deleteMany({
      where: {
        OR: [{ organizationId }, { targetOrganizationId: organizationId }],
        action: { not: "GDPR_DELETE" },
        createdAt: { lt: sevenYears },
      },
    });
    // Last, and after the month of late passes: without it nobody comes back here.
    await rawPrisma.auditLog.deleteMany({
      where: { organizationId, action: "GDPR_DELETE", createdAt: { lt: new Date(sevenYears.getTime() - 40 * DAY_MS) } },
    });
  }
  return organizations;
}

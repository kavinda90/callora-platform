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
import { rawPrisma, reportError } from "@callora/shared";

const monthsBefore = (now: Date, months: number): Date => {
  const at = new Date(now);
  at.setUTCMonth(at.getUTCMonth() - months);
  return at;
};

export async function eraseExpired(now = new Date()): Promise<number> {
  // Written once the data is erased; a deletion that was only asked for has none.
  const deletions = await rawPrisma.auditLog.findMany({
    where: { action: "GDPR_DELETE", organizationId: { not: null } },
    select: { organizationId: true },
    distinct: ["organizationId"],
  });
  let failed = 0;
  for (const { organizationId } of deletions) {
    if (!organizationId) continue;
    try {
      await eraseExpiredOf(organizationId, now);
    } catch (err: unknown) {
      failed++;
      reportError("job", "crm-service", err);
    }
  }
  if (failed > 0) throw new Error(`expired records not erased for ${failed} of ${deletions.length} deleted organisations`);
  return deletions.length;
}

async function eraseExpiredOf(organizationId: string, now: Date): Promise<void> {
  const organization = await rawPrisma.organization.findUnique({
    where: { id: organizationId },
    select: { gdprDeletedAt: true },
  });
  if (!organization?.gdprDeletedAt) return;
  // An older record belongs to a deletion that was called off.
  const deletion = await rawPrisma.auditLog.findFirst({
    where: { organizationId, action: "GDPR_DELETE", createdAt: { gte: organization.gdprDeletedAt } },
    select: { createdAt: true },
  });
  if (!deletion) return;

  const oneYear = monthsBefore(now, 12);
  const fiveYears = monthsBefore(now, 5 * 12);
  const sevenYears = monthsBefore(now, 7 * 12);

  await rawPrisma.emailLog.deleteMany({ where: { organizationId, createdAt: { lt: oneYear } } });
  if (deletion.createdAt < fiveYears) {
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
  const audit = { OR: [{ organizationId }, { targetOrganizationId: organizationId }], action: { not: "GDPR_DELETE" } };
  await rawPrisma.auditLog.deleteMany({ where: { ...audit, createdAt: { lt: sevenYears } } });

  // Last, once nothing is left to come back for: this job finds the customer by it.
  if (deletion.createdAt >= sevenYears) return;
  const left = await Promise.all([
    rawPrisma.emailLog.count({ where: { organizationId } }),
    rawPrisma.creditTransaction.count({ where: { organizationId } }),
    rawPrisma.dunningState.count({ where: { organizationId } }),
    rawPrisma.usageRecord.count({ where: { organizationId } }),
    rawPrisma.auditLog.count({ where: audit }),
  ]);
  if (left.some((n: number) => n > 0)) return;
  await rawPrisma.auditLog.deleteMany({ where: { organizationId, action: "GDPR_DELETE" } });
}

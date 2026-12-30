/**
 * CAL-302: which open tasks are about someone who must not be called, for the Tasks
 * page. Calls themselves are checked in calling-service (compliance/optOut.ts). The
 * organisation's uploaded do-not-call list is stored hashed and isn't read here.
 */
import { oldPhoneForms, parsePhone, prisma } from "@callora/shared";

interface TaskLead {
  organizationId: string;
  phone: string | null;
  doNotCall: boolean;
}

export async function tasksNotToCall(
  organizationId: string,
  tasks: { id: string; completed: boolean; lead: TaskLead | null }[],
): Promise<Set<string>> {
  const marked = new Set<string>();
  const formsOfTask = new Map<string, string[]>();
  for (const { id, completed, lead } of tasks) {
    // An old wrong link can name another customer's lead (CAL-120).
    if (completed || lead?.organizationId !== organizationId) continue;
    if (lead.doNotCall) marked.add(id);
    else if (lead.phone) {
      const phone = parsePhone(lead.phone);
      formsOfTask.set(id, "problem" in phone ? [lead.phone] : [lead.phone, ...oldPhoneForms(phone)]);
    }
  }
  const forms = [...new Set([...formsOfTask.values()].flat())];
  if (!forms.length) return marked;

  const [leads, blacklist, shared]: [{ phone: string | null }[], { phoneNumber: string }[], { phoneE164: string }[]] =
    await Promise.all([
      // Deleted leads count: deleting a lead doesn't take back its opt-out.
      prisma.lead.findMany({ where: { organizationId, doNotCall: true, phone: { in: forms } }, select: { phone: true } }),
      prisma.blacklist.findMany({ where: { organizationId, phoneNumber: { in: forms } }, select: { phoneNumber: true } }),
      prisma.dncEntry.findMany({
        where: { phoneE164: { in: forms }, OR: [{ expiresAt: null }, { expiresAt: { gte: new Date() } }] },
        select: { phoneE164: true },
      }),
    ]);
  const blocked = new Set([...leads.map((l) => l.phone), ...blacklist.map((b) => b.phoneNumber), ...shared.map((d) => d.phoneE164)]);
  for (const [id, own] of formsOfTask) if (own.some((form) => blocked.has(form))) marked.add(id);
  return marked;
}

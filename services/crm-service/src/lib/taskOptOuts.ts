/**
 * CAL-302: which open tasks are about someone who must not be called, for the Tasks
 * page. Calls themselves are checked in calling-service (compliance/optOut.ts). The
 * organisation's uploaded do-not-call list is stored hashed and isn't read here; the
 * page says so.
 */
import { oldPhoneForms, phonesToBlock, prisma } from "@callora/shared";

interface Linked {
  organizationId: string;
  phone: string | null;
}
interface OpenTask {
  id: string;
  completed: boolean;
  lead: (Linked & { doNotCall: boolean; contactId: string | null }) | null;
  contact: (Linked & { id: string }) | null;
}

/** The soft-delete filter is off: deleting a lead doesn't take back its opt-out. */
const includeDeleted: object = { _includeDeleted: true };
/** Numbers per query: each has up to 13 forms, and Postgres takes 32,767 values. */
const BATCH = 500;

/** Every number the text can mean, in one form, however it is written. */
const numbersOf = (raw: string | null) => {
  const read = phonesToBlock(raw);
  return "phones" in read ? read.phones : [];
};

/** `unclear`: a number that nobody can read, so that it can't be compared with the lists. */
export async function tasksNotToCall(organizationId: string, tasks: OpenTask[]): Promise<{ marked: Set<string>; unclear: Set<string> }> {
  const marked = new Set<string>();
  const unclear = new Set<string>();
  /** Task by task, whom it is about: the opt-out can be on another of the contact's leads (CAL-304). */
  const contacts = new Map<string, string[]>();
  const numbers = new Map<string, string[]>();
  const forms = new Map<string, string[]>();
  for (const { id, completed, lead, contact } of tasks) {
    if (completed) continue;
    // An old wrong link can name another customer's lead or contact (CAL-120).
    const own = [lead, contact].filter((linked) => linked?.organizationId === organizationId);
    if (own.includes(lead) && lead?.doNotCall) marked.add(id);
    const phones = own.flatMap((linked) => numbersOf(linked!.phone));
    for (const phone of phones) forms.set(phone.e164, oldPhoneForms(phone));
    numbers.set(id, phones.map((phone) => phone.e164));
    if (own.some((linked) => linked!.phone?.trim() && !numbersOf(linked!.phone).length)) unclear.add(id);
    const about = [own.includes(contact) && contact?.id, own.includes(lead) && lead?.contactId].filter((c) => typeof c === "string");
    if (about.length) contacts.set(id, about);
  }
  if (!forms.size && !contacts.size) return { marked, unclear };

  const leads: { phone: string | null; contactId: string | null }[] = await prisma.lead.findMany({
    where: { organizationId, doNotCall: true },
    select: { phone: true, contactId: true },
    ...includeDeleted,
  });
  const blacklist: { phoneNumber: string }[] = await prisma.blacklist.findMany({
    where: { organizationId },
    select: { phoneNumber: true },
  });
  const blocked = new Set(
    [...leads.map((l) => l.phone), ...blacklist.map((b) => b.phoneNumber)].flatMap((raw) => numbersOf(raw).map((p) => p.e164)),
  );
  const all = [...forms];
  for (let i = 0; i < all.length; i += BATCH) {
    const batch = all.slice(i, i + BATCH);
    const listed: { phoneE164: string }[] = await prisma.dncEntry.findMany({
      where: {
        phoneE164: { in: batch.flatMap(([, written]) => written) },
        OR: [{ expiresAt: null }, { expiresAt: { gte: new Date() } }],
      },
      select: { phoneE164: true },
    });
    const found = new Set(listed.map((d) => d.phoneE164));
    for (const [e164, written] of batch) if (written.some((form) => found.has(form))) blocked.add(e164);
  }
  for (const [id, own] of numbers) if (own.some((e164) => blocked.has(e164))) marked.add(id);
  const refused = new Set(leads.map((l) => l.contactId));
  for (const [id, about] of contacts) if (about.some((contactId) => refused.has(contactId))) marked.add(id);
  return { marked, unclear };
}

/**
 * CAL-097: the one check for an opt-out, over all four lists: leads marked
 * do-not-call, the Blacklist page, the organisation's do-not-call list and the
 * platform list. An opt-out holds however the number was written. If any list
 * can't be read, the number counts as blocked. Phone numbers are never logged.
 */
import {
  DNCBlockedError,
  findBlacklisted,
  logger,
  oldPhoneForms,
  optOutDigits,
  parsePhone,
  prisma,
  withTrunkZero,
  type ReadPhone,
} from "@callora/shared";
import { hashPhone } from "../lib/phone.js";

/** The client, or a transaction. */
type Db = Pick<typeof prisma, "$queryRaw" | "dNCEntry" | "dncEntry">;

export const UNREADABLE_PHONE = "unreadable_phone_number";

type List = (db: Db, phone: ReadPhone, organizationId: string) => Promise<string | null>;

/** Deleted leads count: deleting a lead doesn't take back its opt-out. */
const markedLead: List = async (db, phone, organizationId) => {
  const rows = await db.$queryRaw<{ id: string }[]>`
    SELECT "id" FROM "Lead"
    WHERE "organizationId" = ${organizationId}
      AND "doNotCall"
      AND position(${optOutDigits(phone)} in replace(
        regexp_replace(normalize(left("phone", 256), NFKC), '[^0-9]+', '', 'g'),
        ${withTrunkZero(phone)}, ${phone.e164.slice(1)})) > 0
    LIMIT 1`;
  return rows.length > 0 ? "lead_do_not_call" : null;
};

const blacklist: List = async (db, phone, organizationId) =>
  (await findBlacklisted(db, organizationId, phone.e164)) ? "blacklist" : null;

/** Hashed, so it can't be read back: every old form of the number is hashed. */
const tenantList: List = async (db, phone, organizationId) => {
  const row = await db.dNCEntry.findFirst({
    where: {
      phoneHash: { in: oldPhoneForms(phone).map(hashPhone) },
      OR: [{ organizationId }, { organizationId: null }],
    },
    select: { source: true },
  });
  return row ? `dnc_tenant:${row.source}` : null;
};

const platformList: List = async (db, phone) => {
  const forms = oldPhoneForms(phone);
  // Entries with an extension stuck to the end. A range uses the index, which
  // `LIKE` alone doesn't.
  const countryCode = phone.e164.slice(1, phone.e164.length - phone.national.length);
  const starts = [phone.e164, `+${countryCode}0${phone.national}`];
  const rows = await db.dncEntry.findMany({
    where: {
      AND: [
        {
          OR: [
            { phoneE164: { in: forms } },
            ...starts.map((start) => ({ phoneE164: { gte: start, lte: `${start}9999999` } })),
          ],
        },
        { OR: [{ expiresAt: null }, { expiresAt: { gte: new Date() } }] },
      ],
    },
    select: { phoneE164: true, source: true },
  });
  const row = rows.find((r: { phoneE164: string; source: string }) => forms.includes(r.phoneE164) || starts.some((s) => r.phoneE164.startsWith(s)));
  return row ? `dnc_platform:${row.source}` : null;
};

const LISTS: [string, List][] = [
  ["lead", markedLead],
  ["blacklist", blacklist],
  ["tenant_dnc", tenantList],
  ["platform_dnc", platformList],
];

/** Null only if all four lists were read and none has the number. */
export async function findOptOut(
  db: Db,
  phone: string,
  organizationId: string
): Promise<{ source: string } | null> {
  // Prisma ignores an undefined filter, so a missing id must never reach it.
  if (!organizationId) return { source: "compliance_check_failed:no_organization" };
  const parsed = parsePhone(phone);
  if ("problem" in parsed) return { source: UNREADABLE_PHONE };
  for (const [name, list] of LISTS) {
    try {
      const source = await list(db, parsed, organizationId);
      if (source) return { source };
    } catch (err: unknown) {
      // No error text: Prisma's can repeat the arguments.
      const { name: error, code } = (err ?? {}) as { name?: unknown; code?: unknown };
      logger.warn({ organizationId, list: name, error, code }, "[optOut] list can't be read, call refused");
      return { source: `compliance_check_failed:${name}` };
    }
  }
  return null;
}

/** Throws `DNCBlockedError` if `findOptOut` finds anything. */
export async function assertNotOptedOut(
  db: Db,
  phone: string,
  organizationId: string,
  leadId: string
): Promise<void> {
  const optOut = await findOptOut(db, phone, organizationId);
  if (optOut) throw new DNCBlockedError(optOut.source, leadId);
}

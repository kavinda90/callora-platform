/**
 * CAL-097: the Blacklist page's entries, compared by digits, so that an entry
 * matches however the number was written.
 */
import { optOutDigits, parsePhone, withTrunkZero, type ReadPhone } from "./phone.js";
import type { Prisma } from "./prisma/generated/index.js";

type Entry = { id: string; phoneNumber: string };
type Db = Pick<Prisma.TransactionClient, "$queryRaw">;

async function findEntry(db: Db, organizationId: string, phone: ReadPhone): Promise<Entry | null> {
  // Raw SQL doesn't get the soft-delete filter from the Prisma extension. `left`:
  // normalize() takes quadratic time on some text, and the entry is a customer's.
  const rows = await db.$queryRaw<Entry[]>`
    SELECT "id", "phoneNumber" FROM "Blacklist"
    WHERE "organizationId" = ${organizationId}
      AND "deletedAt" IS NULL
      AND position(${optOutDigits(phone)} in replace(
        regexp_replace(normalize(left("phoneNumber", 256), NFKC), '[^0-9]+', '', 'g'),
        ${withTrunkZero(phone)}, ${phone.e164.slice(1)})) > 0
    LIMIT 1`;
  return rows[0] ?? null;
}

/**
 * The organisation's entry for this number. Null if there is none, or if the
 * number can't be read: refuse such a number before asking.
 */
export async function findBlacklisted(db: Db, organizationId: string, phone: unknown): Promise<Entry | null> {
  if (!organizationId) throw new Error("organizationId is required");
  const parsed = parsePhone(phone);
  return "problem" in parsed ? null : findEntry(db, organizationId, parsed);
}

/** True if the number must not be called. A number that can't be read is never cleared. */
export async function isBlacklisted(db: Db, organizationId: string, phone: unknown): Promise<boolean> {
  if (!organizationId) throw new Error("organizationId is required");
  const parsed = parsePhone(phone);
  return "problem" in parsed || (await findEntry(db, organizationId, parsed)) !== null;
}

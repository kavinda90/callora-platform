/**
 * Encrypts the keys of customers' connected calendars and GoHighLevel accounts that were
 * stored before CAL-083. Safe to repeat: encrypted ones stay as they are.
 *
 *   node services/platform-service/dist/seed/encryptTokens.js
 */
import { isSealedToken, prisma, sealToken } from "@callora/shared";
import { writeAuditOrThrow } from "../lib/audit.js";
import { runCommand, SeedError } from "./run.js";

interface Row { id: string; accessToken: string; refreshToken: string | null }
const select = { id: true, accessToken: true, refreshToken: true };
const seal = (key: string): string => (isSealedToken(key) ? key : sealToken(key));

const isPlain = ({ accessToken, refreshToken }: Row): boolean =>
  !isSealedToken(accessToken) || (refreshToken !== null && !isSealedToken(refreshToken));

export async function encryptTokens(): Promise<string> {
  try {
    sealToken("test");
  } catch {
    throw new SeedError("SECRETS_ENCRYPTION_KEY is missing or wrong.");
  }
  type Tx = Pick<typeof prisma, "calendarConnection" | "ghlConnection" | "auditLog">;
  const changed = await prisma.$transaction(async (tx: Tx) => {
    const calendars = ((await tx.calendarConnection.findMany({ select })) as Row[]).filter(isPlain);
    const ghl = ((await tx.ghlConnection.findMany({ select })) as Row[]).filter(isPlain);

    // Only if the row still has the keys that were read: the app may have renewed them meanwhile.
    let count = 0;
    // GoHighLevel first, in the same order as an account's deletion.
    for (const { id, accessToken, refreshToken } of ghl) {
      if (refreshToken === null) continue; // the column can't be empty
      const data = { accessToken: seal(accessToken), refreshToken: seal(refreshToken) };
      count += (await tx.ghlConnection.updateMany({ where: { id, accessToken, refreshToken }, data })).count;
    }
    for (const { id, accessToken, refreshToken } of calendars) {
      const data = { accessToken: seal(accessToken), refreshToken: refreshToken === null ? null : seal(refreshToken) };
      count += (await tx.calendarConnection.updateMany({ where: { id, accessToken, refreshToken }, data })).count;
    }
    if (count) {
      await writeAuditOrThrow(tx, {
        actorType: "SYSTEM",
        actorId: "seed:encrypt-tokens",
        action: "connection_keys_encrypted",
        target: `${count} connections`,
      });
    }
    return count;
  }, { timeout: 60_000 });
  return `${changed} connections encrypted.`;
}

if (require.main === module) void runCommand(encryptTokens);

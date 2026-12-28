/**
 * Creates a super-admin, or gives one a new password (CAL-252). The password is made
 * here and shown once, so it is never typed into a command or saved in a file.
 *
 *   node services/platform-service/dist/seed/admin.js you@example.com [--reset-password]
 */
import { randomBytes } from "node:crypto";
import { parseArgs } from "node:util";
import bcrypt from "bcryptjs";
import { z } from "zod";
import { prisma } from "@callora/shared";
import { writeAuditOrThrow } from "../lib/audit.js";

/** Returns the new password. */
export async function seedAdmin(args: string[]): Promise<string> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { "reset-password": { type: "boolean" } },
  });
  const email = z.string().email().safeParse(positionals[0]?.toLowerCase());
  if (!email.success || positionals.length !== 1) throw new Error("Give one email address.");
  const reset = values["reset-password"] === true;

  const password = randomBytes(18).toString("base64url");
  const passwordHash = await bcrypt.hash(password, 12);
  await prisma.$transaction(async (tx: Pick<typeof prisma, "platformUser" | "auditLog">) => {
    const where = { email: email.data };
    const existing = await tx.platformUser.findUnique({ where, select: { id: true } });
    if (existing && !reset) throw new Error("This admin exists. Add --reset-password for a new password.");
    if (!existing && reset) throw new Error("There is no admin with this address.");
    const admin = existing
      ? await tx.platformUser.update({ where, data: { passwordHash } })
      : await tx.platformUser.create({ data: { ...where, passwordHash, isSuperAdmin: true } });
    await writeAuditOrThrow(tx, {
      actorType: "SYSTEM",
      actorId: "seed:admin",
      action: reset ? "platform_admin_password_reset" : "platform_admin_created",
      target: admin.id,
    });
  });
  return password;
}

if (require.main === module) {
  seedAdmin(process.argv.slice(2))
    .then((password) => console.log(`Password, shown only now. Save it in your password manager:\n${password}`))
    .catch((err: unknown) => {
      console.error(`Nothing was changed. ${err instanceof Error ? err.message : "Unknown error"}`);
      process.exitCode = 1;
    })
    .finally(() => prisma.$disconnect());
}

import { prisma } from "@callora/shared";

/** CAL-160 — one mailbox, one account: addresses are stored in lower case. */
export const normalizeEmail = (email: unknown): string => String(email ?? "").trim().toLowerCase();

/**
 * The account of an address, however it is typed. As typed first: an account from
 * before CAL-160 may be stored with capitals.
 */
export async function findAccount(email: unknown) {
  const typed = String(email ?? "").trim();
  const lower = normalizeEmail(typed);
  if (!lower) return null;
  const user = await prisma.user.findUnique({ where: { email: typed } });
  if (user || typed === lower) return user;
  return prisma.user.findUnique({ where: { email: lower } });
}

/** As `findAccount`, but nobody who was removed from their team (CAL-259). */
export async function findActiveAccount(email: unknown) {
  const user = await findAccount(email);
  return user?.deletedAt ? null : user;
}

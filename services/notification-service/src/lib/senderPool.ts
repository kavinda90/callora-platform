/**
 * Sender pool allocator — Wave A.
 *
 * Picks the least-loaded ACTIVE sender from a healthy ACTIVE domain in the
 * Callora-managed cold-email pool. Daily counters auto-reset when the UTC
 * day-of-year changes (no separate reset job required).
 *
 * Allocation rules:
 *   1. Prefer the recipient's previously-assigned sender if it's still
 *      ACTIVE and under cap (preserves "same human" across the sequence).
 *   2. Otherwise pick from senders whose domain is ACTIVE (not WARMING
 *      below remaining cap, not COOLDOWN/SUSPENDED) and not in cooldown.
 *   3. Among candidates, sort by sentToday/dailyCap ratio ascending so
 *      load is spread evenly. Tie-break by rotationWeight desc, then
 *      lastSentAt asc (the longest-idle sender wins).
 *   A domain sends only if all its DNS flags are true. While an organisation
 *   has a SUSPENDED domain, it gets no pool sender at all (CAL-126).
 *   4. If nothing is available, return null — caller decides whether to
 *      defer (push nextSendAt forward) or skip.
 *
 * The allocator does NOT increment counters here — `recordSenderUse` is
 * called from the actual send path so failures don't burn the cap.
 */

import { prisma } from "@callora/shared";
import { isVerified } from "./domainStatus.js";
import { poolClosedTo } from "./poolUse.js";

// Local structural types — we deliberately do NOT import the generated
// Prisma model types here because @callora/shared doesn't re-export them
// and reaching across packages into shared/src/prisma/generated is brittle.
// These are the subset of fields the allocator actually reads.
type DomainRow = {
  id: string;
  status: string;
  cooldownUntil: Date | null;
  dayOfYearCounter: number | null;
  sentToday: number;
  dailyCapCurrent: number;
  rotationWeight: number;
  organizationId: string | null;
  spfVerified: boolean;
  dkimVerified: boolean;
  dmarcVerified: boolean;
};
type SenderRow = {
  id: string;
  fromEmail: string;
  fromName: string;
  replyToEmail: string | null;
  status: string;
  dailyCap: number;
  dayOfYearCounter: number | null;
  sentToday: number;
  lastSentAt: Date | null;
  domain: DomainRow;
};

function utcDayOfYear(d: Date = new Date()): number {
  const start = Date.UTC(d.getUTCFullYear(), 0, 0);
  const diff = d.getTime() - start;
  return Math.floor(diff / (1000 * 60 * 60 * 24));
}

export interface AllocatedSender {
  sender: SenderRow;
  domain: DomainRow;
}

/** Returns true if the domain is currently eligible to send. */
function domainSendable(domain: DomainRow, today: number): boolean {
  if (domain.status !== "ACTIVE" && domain.status !== "WARMING") return false;
  if (!isVerified(domain)) return false;
  if (domain.cooldownUntil && domain.cooldownUntil > new Date()) return false;
  const sentToday = domain.dayOfYearCounter === today ? domain.sentToday : 0;
  return sentToday < domain.dailyCapCurrent;
}

function senderSendable(sender: SenderRow, today: number): boolean {
  if (sender.status !== "ACTIVE") return false;
  const sentToday = sender.dayOfYearCounter === today ? sender.sentToday : 0;
  return sentToday < sender.dailyCap;
}

function effectiveCount(
  obj: { dayOfYearCounter: number | null; sentToday: number },
  today: number,
): number {
  return obj.dayOfYearCounter === today ? obj.sentToday : 0;
}

/**
 * Allocate a sender for the given recipient. Pass `preferredSenderId` from
 * the recipient row to keep affinity sticky across sequence steps.
 *
 * `forOrganizationId` (Wave E) — when supplied, the allocator first tries
 * tenant-owned domains for that org and only falls back to the shared pool
 * (organizationId IS NULL) if no tenant-owned domain has capacity.
 */
export async function allocateSender(
  preferredSenderId: string | null = null,
  forOrganizationId: string | null = null,
): Promise<AllocatedSender | null> {
  const today = utcDayOfYear();

  // An organisation with a suspended domain, or whose emails cost the pool too much
  // (CAL-149), may not send through the pool.
  // Looked up once, and only when a pool sender would be used.
  let poolAllowed: boolean | undefined;
  const mayUsePool = async (): Promise<boolean> =>
    (poolAllowed ??=
      !forOrganizationId ||
      ((await prisma.coldEmailDomain.findFirst({
        where: { organizationId: forOrganizationId, status: "SUSPENDED" },
        select: { id: true },
      })) === null &&
        !(await poolClosedTo(forOrganizationId))));

  if (preferredSenderId) {
    const preferred = (await prisma.coldEmailSender.findUnique({
      where: { id: preferredSenderId },
      include: { domain: true },
    })) as SenderRow | null;
    if (
      preferred &&
      senderSendable(preferred, today) &&
      domainSendable(preferred.domain, today) &&
      // Theirs, or a pool sender they may use. Never another organisation's.
      (preferred.domain.organizationId === null
        ? await mayUsePool()
        : preferred.domain.organizationId === forOrganizationId)
    ) {
      return { sender: preferred, domain: preferred.domain };
    }
  }

  // Pull every active candidate; pool is small (tens of mailboxes), no need
  // for SQL-side ranking.
  const senders = (await prisma.coldEmailSender.findMany({
    where: { status: "ACTIVE" },
    include: { domain: true },
  })) as SenderRow[];

  let eligible = senders.filter(
    (s) => domainSendable(s.domain, today) && senderSendable(s, today),
  );
  if (!eligible.length) return null;

  // Wave E — prefer tenant-owned domains for the requesting org. Only fall
  // back to shared pool (organizationId IS NULL) if no tenant-owned has
  // capacity. Domains owned by OTHER tenants are NEVER used to send for an
  // unrelated org.
  if (forOrganizationId) {
    const tenantOwned = eligible.filter(
      (s) => s.domain.organizationId === forOrganizationId,
    );
    const sharedPool = eligible.filter(
      (s) => s.domain.organizationId === null,
    );
    eligible = tenantOwned.length ? tenantOwned : sharedPool;
    if (!eligible.length) return null;
    if (!tenantOwned.length && !(await mayUsePool())) return null;
  } else {
    // No org context — only use shared pool.
    eligible = eligible.filter((s) => s.domain.organizationId === null);
    if (!eligible.length) return null;
  }

  eligible.sort((a, b) => {
    const aRatio = effectiveCount(a, today) / Math.max(a.dailyCap, 1);
    const bRatio = effectiveCount(b, today) / Math.max(b.dailyCap, 1);
    if (aRatio !== bRatio) return aRatio - bRatio;
    if (a.domain.rotationWeight !== b.domain.rotationWeight) {
      return b.domain.rotationWeight - a.domain.rotationWeight;
    }
    const aLast = a.lastSentAt?.getTime() ?? 0;
    const bLast = b.lastSentAt?.getTime() ?? 0;
    return aLast - bLast;
  });

  const pick = eligible[0];
  return { sender: pick, domain: pick.domain };
}

/**
 * Increment per-day counters for both the sender and its domain. Resets
 * the counter when the UTC day-of-year has rolled over. Safe to call from
 * the send worker after a successful Resend dispatch.
 */
export async function recordSenderUse(senderId: string): Promise<void> {
  const today = utcDayOfYear();
  const sender = await prisma.coldEmailSender.findUnique({
    where: { id: senderId },
    include: { domain: true },
  });
  if (!sender) return;

  const senderSentToday =
    sender.dayOfYearCounter === today ? sender.sentToday + 1 : 1;
  const domainSentToday =
    sender.domain.dayOfYearCounter === today
      ? sender.domain.sentToday + 1
      : 1;

  await prisma.$transaction([
    prisma.coldEmailSender.update({
      where: { id: sender.id },
      data: {
        dayOfYearCounter: today,
        sentToday: senderSentToday,
        lastSentAt: new Date(),
      },
    }),
    prisma.coldEmailDomain.update({
      where: { id: sender.domain.id },
      data: {
        dayOfYearCounter: today,
        sentToday: domainSentToday,
      },
    }),
  ]);
}

export const SENDER_HAS_SENT = {
  error: "sender_has_sent",
  explanation: "This mailbox has sent email, so it can't be deleted. Pause it instead.",
};

/**
 * False for a mailbox that has sent, and then nothing is deleted: later bounces and
 * complaints about its emails couldn't be counted for its domain any more (CAL-150).
 */
export async function deleteUnusedSender(id: string): Promise<boolean> {
  return prisma.$transaction(async (tx: Parameters<Parameters<typeof prisma.$transaction>[0]>[0]) => {
    // Waits for an email that is being written.
    await tx.$queryRaw`SELECT 1 FROM "ColdEmailSender" WHERE "id" = ${id} FOR UPDATE`;
    const { count } = await tx.coldEmailSender.deleteMany({ where: { id, sends: { none: {} } } });
    return count === 1;
  });
}

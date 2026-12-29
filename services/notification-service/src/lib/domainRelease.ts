/**
 * Who may register a sender domain, and when one is given up again (CAL-130).
 * A name can be registered once, so one that nobody uses would keep its owner out.
 */
import { setTimeout as sleep } from "node:timers/promises";
import { customerAudit, prisma, logger, describeVendorError } from "@callora/shared";
import { applyDomainRead, readDomain } from "./domainCheck.js";
import { deleteResendDomain, ResendError } from "./resendClient.js";
import type { ChangedBy } from "./domainStatus.js";
import { heldByOperator, SENDER_HELD } from "./senderHold.js";

type Tx = Parameters<Parameters<typeof prisma.$transaction>[0]>[0];
type Row = NonNullable<Awaited<ReturnType<typeof prisma.coldEmailDomain.findUnique>>>;
export interface Refusal {
  error: string;
  explanation: string;
}

const OWN_DOMAINS = ["callora.com", "callora.ai", "callora.io", "redot.global", "redotglobal.agency"];

/** Ours, or under one of ours. */
export const isOwnDomain = (domain: string): boolean =>
  OWN_DOMAINS.some((own) => domain === own || domain.endsWith(`.${own}`));

/** A customer's domain that was never verified is given up after this. */
export const UNVERIFIED_DAYS = 14;
/** All customers share the number of domains that our Resend account may hold. */
const MAX_UNVERIFIED = 5;

const NEVER_VERIFIED = { status: { in: ["PENDING_DNS", "VERIFYING"] as ("PENDING_DNS" | "VERIFYING")[] }, warmupStartedAt: null };

/** Why a customer can't register this domain, given in lower case. */
export async function registrationRefusal(domain: string, organizationId: string): Promise<Refusal | null> {
  if (isOwnDomain(domain)) {
    return { error: "primary_domain_blocked", explanation: "This domain belongs to Callora. Use a domain you own." };
  }
  if (await prisma.coldEmailDomain.findUnique({ where: { domain }, select: { id: true } })) {
    return { error: "domain_exists", explanation: "This domain is already registered. If it is yours, contact us." };
  }
  // Above or below a domain that we suspended, or one of our shared domains.
  const labels = domain.split(".");
  const above = labels.slice(1, -1).map((_, i) => labels.slice(i + 1).join("."));
  const related = await prisma.coldEmailDomain.findFirst({
    where: {
      AND: [
        { OR: [{ domain: { in: above } }, { domain: { endsWith: `.${domain}` } }] },
        { OR: [{ status: "SUSPENDED" }, { organizationId: null }] },
      ],
    },
    select: { id: true },
  });
  if (related) {
    return { error: "domain_not_available", explanation: "This domain can't be registered. Contact us if it is yours." };
  }
  const waiting = await prisma.coldEmailDomain.count({ where: { organizationId, ...NEVER_VERIFIED } });
  if (waiting >= MAX_UNVERIFIED) {
    return {
      error: "too_many_unverified",
      explanation: `You have ${MAX_UNVERIFIED} domains that aren't verified yet. Verify or delete one first.`,
    };
  }
  return null;
}

/** Already gone counts as deleted, so a deletion that failed halfway can be repeated. */
async function deleteAtResend(resendDomainId: string | null): Promise<void> {
  if (!resendDomainId) return;
  try {
    await deleteResendDomain(resendDomainId);
  } catch (err) {
    if (!(err instanceof ResendError && err.status === 404)) throw err;
  }
}

/** A domain that Resend holds but we failed to store would block its owner. */
export async function undoRegistration(resendDomainId: string): Promise<void> {
  try {
    if (await prisma.coldEmailDomain.findUnique({ where: { resendDomainId }, select: { id: true } })) return;
    await deleteAtResend(resendDomainId);
  } catch (err) {
    logger.error({ resendDomainId, err: describeVendorError(err) }, "[domain-release] a domain is left at Resend");
  }
}

/**
 * Delete a domain at Resend and here, if `check` still allows it with the row
 * locked. The locks also keep an email from being written for it meanwhile.
 * Resend comes first: if it fails nothing changes here, and it can be repeated.
 * Throws if Resend can't be asked.
 */
async function releaseDomain(
  id: string,
  actor: { actorType: string; actorId: string; cause: string; target?: string; metadata?: Record<string, unknown> },
  check: (tx: Tx, row: Row) => Promise<Refusal | null>,
  keepRow: (row: Row) => boolean = () => false,
): Promise<Refusal | null> {
  return prisma.$transaction(
    async (tx: Tx) => {
      // Mailboxes first, as `recordSenderUse` does.
      await tx.$queryRaw`SELECT 1 FROM "ColdEmailSender" WHERE "domainId" = ${id} ORDER BY "id" FOR UPDATE`;
      await tx.$queryRaw`SELECT 1 FROM "ColdEmailDomain" WHERE "id" = ${id} FOR UPDATE`;
      const row = await tx.coldEmailDomain.findUnique({ where: { id } });
      if (!row) return null;
      const refusal = await check(tx, row);
      if (refusal) return refusal;

      await deleteAtResend(row.resendDomainId);
      await tx.coldEmailSender.deleteMany({ where: { domainId: id } });
      if (keepRow(row)) await tx.coldEmailDomain.update({ where: { id }, data: { resendDomainId: null } });
      else await tx.coldEmailDomain.delete({ where: { id } });
      await tx.auditLog.create({
        data: {
          actorType: actor.actorType,
          actorId: actor.actorId,
          target: actor.target,
          organizationId: row.organizationId,
          targetOrganizationId: row.organizationId,
          action: "COLD_DOMAIN_DELETE",
          entity: "ColdEmailDomain",
          entityId: id,
          metadata: { ...actor.metadata, domain: row.domain, status: row.status, cause: actor.cause },
        },
      });
      return null;
    },
    { timeout: 15_000, maxWait: 5_000 },
  );
}

const NOT_FOUND: Refusal = { error: "not_found", explanation: "This domain no longer exists." };

async function hasSent(tx: Tx, domainId: string): Promise<boolean> {
  return (await tx.coldEmailSender.findFirst({ where: { domainId, sends: { some: {} } }, select: { id: true } })) !== null;
}

async function hasHeldMailbox(tx: Tx, domainId: string): Promise<boolean> {
  const senders = await tx.coldEmailSender.findMany({ where: { domainId }, select: { id: true } });
  for (const sender of senders) if (await heldByOperator(tx, sender.id)) return true;
  return false;
}

/**
 * Null, or why nothing was deleted. Not a way out of a stop, and not one that has
 * sent: a new registration would start with a clean score (CAL-126 Q5, CAL-150).
 */
export async function deleteOwnDomain(id: string, user: ChangedBy): Promise<Refusal | null> {
  return releaseDomain(id, { ...customerAudit(user), cause: "customer" }, async (tx, row) => {
    if (row.organizationId !== user.organizationId) return NOT_FOUND;
    if (row.status === "SUSPENDED" || row.status === "COOLDOWN") {
      return { error: "domain_stopped", explanation: "This domain is stopped at the moment, so it can't be deleted. Contact us." };
    }
    if (await hasSent(tx, id)) {
      return {
        error: "domain_has_sent",
        explanation: "This domain has sent email, so it can't be deleted. Pause its mailboxes instead, or contact us.",
      };
    }
    return (await hasHeldMailbox(tx, id)) ? SENDER_HELD : null;
  });
}

const JOB = { actorType: "SYSTEM", actorId: "system" };
/** The job's reason to leave a domain alone; nobody reads it. */
const KEEP: Refusal = { error: "keep", explanation: "" };

/** Give up domains that were never verified in time. One that turns out to be verified starts instead. */
async function releaseUnverified(now: Date, pauseMs: number): Promise<void> {
  const before = new Date(now.getTime() - UNVERIFIED_DAYS * 24 * 60 * 60 * 1000);
  const old = await prisma.coldEmailDomain.findMany({
    where: { ...NEVER_VERIFIED, organizationId: { not: null }, createdAt: { lt: before } },
  });
  for (const row of old) {
    await sleep(pauseMs);
    try {
      const readAt = new Date();
      const remote = row.resendDomainId ? await readDomain(row.resendDomainId) : "gone";
      if (remote !== "gone" && remote.status === "verified") {
        await applyDomainRead(row, remote, readAt, "job");
        continue;
      }
      await releaseDomain(row.id, { ...JOB, cause: "never_verified" }, async (tx, now) =>
        // Verified or stopped meanwhile, or with a mailbox that an operator paused.
        now.warmupStartedAt ||
        !["PENDING_DNS", "VERIFYING"].includes(now.status) ||
        (await hasSent(tx, now.id)) ||
        (await hasHeldMailbox(tx, now.id))
          ? KEEP
          : null,
      );
    } catch (err) {
      logger.warn({ domainId: row.id, err: describeVendorError(err) }, "[domain-release] unverified domain not released");
    }
  }
}

/**
 * Give up the domains of deleted customers, whatever they sent. Of a suspended one
 * the name stays, or a new account could use it at once.
 */
async function releaseDeletedCustomers(pauseMs: number): Promise<void> {
  const owned = await prisma.coldEmailDomain.findMany({
    where: { organizationId: { not: null }, NOT: { status: "SUSPENDED", resendDomainId: null } },
    select: { id: true, organizationId: true },
  });
  if (!owned.length) return;
  const deleted = await prisma.organization.findMany({
    where: { id: { in: [...new Set(owned.map((d: { organizationId: string | null }) => d.organizationId as string))] }, gdprDeletedAt: { not: null } },
    select: { id: true },
  });
  const ids = new Set(deleted.map((o: { id: string }) => o.id));
  for (const row of owned.filter((d: { organizationId: string | null }) => ids.has(d.organizationId as string))) {
    await sleep(pauseMs);
    try {
      await releaseDomain(row.id, { ...JOB, cause: "customer_deleted" }, async () => null, (now) => now.status === "SUSPENDED");
    } catch (err) {
      logger.warn({ domainId: row.id, err: describeVendorError(err) }, "[domain-release] deleted customer's domain not released");
    }
  }
}

/** Once a day. One failure doesn't stop the rest; what failed is tried again tomorrow. */
export async function releaseUnusedDomains(now: Date, pauseMs: number): Promise<void> {
  await releaseDeletedCustomers(pauseMs);
  await releaseUnverified(now, pauseMs);
}

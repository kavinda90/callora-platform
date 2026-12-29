/**
 * The status of a sender domain (CAL-126, CAL-042). After a domain is created,
 * every change of its status goes through here, or through the Resend penalty
 * in `coldSendEvents`, which writes inside its own transaction.
 *
 * A write applies only if the status is still the one the decision was made
 * from, so a suspension saved in the meantime stays.
 */
import { customerAudit, prisma, logger } from "@callora/shared";

export type DomainStatus =
  | "PENDING_DNS"
  | "VERIFYING"
  | "WARMING"
  | "ACTIVE"
  | "COOLDOWN"
  | "SUSPENDED";

export type DomainChangeCause = "customer" | "operator" | "job" | "event";

export interface DomainRead {
  id: string;
  domain: string;
  /** null for a pool domain. */
  organizationId: string | null;
  status: DomainStatus;
}

/** The signed-in user, for `customerAudit`. */
export type ChangedBy = Parameters<typeof customerAudit>[0];

type Flags = { spfVerified: boolean; dkimVerified: boolean; dmarcVerified: boolean };

/** Use as a filter; `isVerified` is the same test on a row. */
export const VERIFIED = { spfVerified: true, dkimVerified: true, dmarcVerified: true } as const;

export function isVerified(row: Flags): boolean {
  return row.spfVerified === true && row.dkimVerified === true && row.dmarcVerified === true;
}

/** A sending domain whose score falls below this stops for 24 hours. */
export const MIN_REPUTATION = 50;

export const COOLDOWN_MS = 24 * 60 * 60 * 1000;

/** The end of a 24-hour cooldown from `now`. A longer stop already stored stays. */
export function cooldownEnd(stored: Date | null | undefined, now: Date): Date {
  const next = new Date(now.getTime() + COOLDOWN_MS);
  return stored && stored > next ? stored : next;
}

/** A failed audit row is logged and never undoes the change. */
export async function auditStatusChange(
  read: DomainRead,
  to: DomainStatus,
  by: DomainChangeCause,
  user?: ChangedBy,
): Promise<void> {
  const actor =
    by === "customer"
      ? user
        ? customerAudit(user)
        : { actorType: "TENANT_USER", actorId: "unknown" }
      : by === "operator"
        ? { actorType: "PLATFORM_USER", actorId: "cold-email-admin" } // The shared token names nobody.
        : { actorType: "SYSTEM", actorId: "system" };
  try {
    await prisma.auditLog.create({
      data: {
        ...actor,
        organizationId: read.organizationId,
        targetOrganizationId: read.organizationId,
        action: "COLD_DOMAIN_STATUS_CHANGE",
        entity: "ColdEmailDomain",
        entityId: read.id,
        metadata: { ...("metadata" in actor && actor.metadata), domain: read.domain, from: read.status, to, cause: by },
      },
    });
  } catch (err) {
    logger.error(
      { domainId: read.id, from: read.status, to, err: (err as Error)?.name },
      "[domain-status] audit write failed",
    );
  }
}

type UpdateArgs = Parameters<typeof prisma.coldEmailDomain.updateMany>[0];

/**
 * Write `data` and the status `to` if the domain still has the status it was
 * read with and matches `opts.where`. Returns false, having written nothing, if
 * not. A `reputationScore` given as an increment is kept between 0 and 100.
 */
export async function changeDomain(
  read: DomainRead,
  to: DomainStatus,
  data: Record<string, unknown>,
  by: DomainChangeCause,
  opts: { user?: ChangedBy; where?: Record<string, unknown> } = {},
): Promise<boolean> {
  const own = { id: read.id, organizationId: read.organizationId };
  const write = () =>
    prisma.coldEmailDomain.updateMany({
      // Own keys last: an extra filter can never widen them.
      where: { ...opts.where, ...own, status: read.status } as UpdateArgs["where"],
      data: { ...data, status: to } as UpdateArgs["data"],
    });
  const clamp = (bound: "lt" | "gt", limit: number) =>
    prisma.coldEmailDomain.updateMany({
      where: { ...own, reputationScore: { [bound]: limit } },
      data: { reputationScore: limit },
    });

  const [{ count }] =
    typeof data.reputationScore === "object"
      ? await prisma.$transaction([write(), clamp("lt", 0), clamp("gt", 100)])
      : [await write()];
  if (!count) return false;
  if (to !== read.status) await auditStatusChange(read, to, by, opts.user);
  return true;
}

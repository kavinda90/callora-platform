/**
 * Cold-send webhook outcomes (CAL-039).
 *
 * planColdSendEvent is pure: (ColdSend row, event type) -> plan | null.
 * applyColdSendPlan runs every outcome of one event in ONE interactive
 * transaction. The first statement is a guarded updateMany (the guard lives in
 * the WHERE, so concurrent deliveries serialise on the row lock under READ
 * COMMITTED); the remaining writes run only when that matched one row. Any
 * error rolls the whole transaction back so a Svix retry applies everything.
 *
 * Every write inside the callback MUST go through `tx`, never `prisma`.
 * Write order (coldSend -> coldRecipient -> coldSequence -> sender read ->
 * coldEmailDomain) matches coldEmailInbound's lock order to avoid deadlocks.
 */
import { prisma } from "@callora/shared";
import { COLD_SEND_ORDER, mayBecome } from "./emailStatus.js";
import { BOUNCE_POINTS, COMPLAINT_POINTS, poolClosedTo } from "./poolUse.js";
import { auditStatusChange, cooldownEnd, MIN_REPUTATION, type DomainRead } from "./domainStatus.js";

export interface ColdSendRow {
  id: string;
  organizationId: string;
  sequenceId: string;
  recipientId: string;
  senderId: string | null;
  status: string;
  deliveredAt: Date | null;
  openedAt: Date | null;
  clickedAt: Date | null;
  bouncedAt: Date | null;
  complainedAt: Date | null;
}

export type ColdSequenceCounter =
  | "totalDelivered"
  | "totalOpened"
  | "totalClicked"
  | "totalBounced"
  | "totalComplained"
  | "totalUnsubscribed";

export interface ColdSendPlan {
  /** Merged into where: { id, ...guard } */
  guard: Record<string, unknown>;
  /** ColdSend update data (timestamps from `now`). */
  data: Record<string, unknown>;
  /** Saved only if the send isn't further already (CAL-044). */
  status: (typeof COLD_SEND_ORDER)[number];
  counter: ColdSequenceCounter;
  stopRecipient: "BOUNCED" | "UNSUBSCRIBED" | null;
  /** Reputation points of the domain. */
  penalty: number | null;
}

export function planColdSendEvent(
  coldSend: ColdSendRow,
  type: string,
  now: Date
): ColdSendPlan | null {
  if (type === "email.delivered" && !coldSend.deliveredAt) {
    return {
      guard: { deliveredAt: null },
      data: { deliveredAt: now },
      status: "DELIVERED",
      counter: "totalDelivered",
      stopRecipient: null,
      penalty: null,
    };
  }
  if (type === "email.opened" && !coldSend.openedAt) {
    return {
      guard: { openedAt: null },
      data: { openedAt: now, openCount: { increment: 1 } },
      status: "OPENED",
      counter: "totalOpened",
      stopRecipient: null,
      penalty: null,
    };
  }
  if (type === "email.clicked" && !coldSend.clickedAt) {
    return {
      guard: { clickedAt: null },
      data: { clickedAt: now, clickCount: { increment: 1 } },
      status: "CLICKED",
      counter: "totalClicked",
      stopRecipient: null,
      penalty: null,
    };
  }
  if (type === "email.bounced" && !coldSend.bouncedAt) {
    return {
      guard: { bouncedAt: null },
      data: { bouncedAt: now },
      status: "BOUNCED",
      counter: "totalBounced",
      stopRecipient: "BOUNCED",
      penalty: BOUNCE_POINTS,
    };
  }
  if (type === "email.complained" && !coldSend.complainedAt) {
    return {
      guard: { complainedAt: null },
      data: { complainedAt: now },
      status: "COMPLAINED",
      counter: "totalComplained",
      stopRecipient: "UNSUBSCRIBED",
      penalty: COMPLAINT_POINTS,
    };
  }
  if (
    (type === "email.unsubscribed" || type === "contact.unsubscribed") &&
    coldSend.status !== "BOUNCED" &&
    coldSend.status !== "COMPLAINED"
  ) {
    return {
      // No time of its own is stored, so the status is what makes it count once.
      guard: mayBecome(COLD_SEND_ORDER, "BOUNCED"),
      data: { status: "BOUNCED" },
      status: "BOUNCED",
      counter: "totalUnsubscribed",
      stopRecipient: "UNSUBSCRIBED",
      penalty: null,
    };
  }
  return null;
}

/**
 * Returns true if this call applied the outcome, false if the guard matched
 * nothing (another delivery already applied it). Throws on any DB error; the
 * whole transaction is rolled back.
 */
export async function applyColdSendPlan(
  coldSend: ColdSendRow,
  plan: ColdSendPlan,
  now: Date
): Promise<boolean> {
  // Audited after the commit, so that a failed audit row can't undo a stop.
  let stopped: DomainRead | null = null;
  const applied = await prisma.$transaction(
    async (tx: Parameters<Parameters<typeof prisma.$transaction>[0]>[0]) => {
      // `as never`: guard/data are built dynamically per event; Prisma's input
      // unions can't be narrowed from Record<string, unknown> without `any`.
      const claimed = await tx.coldSend.updateMany({
        // id last: a guard key can never override or widen the id filter.
        where: { ...plan.guard, id: coldSend.id } as never,
        data: plan.data as never,
      });
      if (claimed.count === 0) return false;
      if (claimed.count > 1) {
        // Invariant violation (id is unique): throw to roll back the tx.
        throw new Error(`cold-send guard matched ${claimed.count} rows`);
      }

      await tx.coldSend.updateMany({
        where: { id: coldSend.id, ...mayBecome(COLD_SEND_ORDER, plan.status) },
        data: { status: plan.status },
      });

      if (plan.stopRecipient) {
        // A stop wins over a reply, which an out-of-office answer could resume. An
        // unsubscribe is never replaced: it would be counted again.
        await tx.coldRecipient.updateMany({
          where: { id: coldSend.recipientId, status: { not: "UNSUBSCRIBED" } },
          data: { status: plan.stopRecipient, nextSendAt: null },
        });
      }

      // Here, so that it doesn't matter who reports the click first: Resend or our own link.
      if (plan.status === "CLICKED") {
        const seq = await tx.coldSequence.findUnique({ where: { id: coldSend.sequenceId }, select: { stopOnClick: true } });
        if (seq?.stopOnClick) {
          // Not someone who has unsubscribed: REPLIED can be resumed.
          await tx.coldRecipient.updateMany({
            where: { id: coldSend.recipientId, status: { in: ["PENDING", "ACTIVE", "PAUSED"] } },
            data: { status: "REPLIED", nextSendAt: null },
          });
        }
      }

      await tx.coldSequence.update({
        where: { id: coldSend.sequenceId },
        data: { [plan.counter]: { increment: 1 } } as never,
      });

      if (plan.penalty !== null && coldSend.senderId) {
        const sender = await tx.coldEmailSender.findUnique({
          where: { id: coldSend.senderId },
          select: { domainId: true, domain: { select: { organizationId: true } } },
        });
        // One customer can't stop a pool domain for everybody (CAL-149).
        let spared = false;
        if (sender?.domain.organizationId === null) {
          // Takes the row lock first, so that events arriving together count each other.
          await tx.coldEmailDomain.update({ where: { id: sender.domainId }, data: { reputationScore: { decrement: 0 } } });
          spared = await poolClosedTo(coldSend.organizationId, tx, coldSend.id);
        }
        if (sender && !spared) {
          // Atomic decrement takes the domain row lock until commit, so the
          // follow-up cooldown write can safely be computed from `after`.
          const after = await tx.coldEmailDomain.update({
            where: { id: sender.domainId },
            data: { reputationScore: { decrement: plan.penalty } },
          });
          // A penalty stops a domain that sends. It never changes one that
          // isn't verified yet or that an operator suspended.
          const stops =
            after.reputationScore < MIN_REPUTATION &&
            (after.status === "WARMING" || after.status === "ACTIVE" || after.status === "COOLDOWN");
          if (stops || after.reputationScore < 0) {
            await tx.coldEmailDomain.updateMany({
              where: { id: sender.domainId, status: after.status },
              data: {
                reputationScore: Math.max(0, after.reputationScore),
                ...(stops
                  ? { status: "COOLDOWN", cooldownUntil: cooldownEnd(after.cooldownUntil, now) }
                  : {}),
              },
            });
            if (stops && after.status !== "COOLDOWN") stopped = after;
          }
        }
      }
      return true;
    }
  );
  if (applied && stopped) await auditStatusChange(stopped, "COOLDOWN", "event");
  return applied;
}

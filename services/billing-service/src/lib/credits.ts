import type Stripe from "stripe";
import { prisma, logger } from "@callora/shared";
import { ensureStripe } from "../services/stripe.js";

/**
 * Credit is added here and nowhere else, for the top-up route and the webhook
 * alike (CAL-091). One `CreditTransaction` row is one attempt: its change to
 * `TOPUP` is the one moment when the balance grows.
 */

export const TOPUP_KIND = {
  pending: "TOPUP_PENDING",
  paid: "TOPUP",
  declined: "TOPUP_DECLINED",
  expired: "TOPUP_EXPIRED",
} as const;

export type LockedLedger = { id: string; balanceCents: number; lifetimeAddedCents: number };

/** What was asked for: a retry must send Stripe exactly the same again. */
export type AttemptMeta = {
  key: string;
  amountCents: number;
  customerId: string;
  paymentMethodId: string;
  userId: string;
  declineMessage?: string;
  declineCode?: string;
};

export function readAttempt(metadata: unknown): AttemptMeta {
  const m = metadata as Partial<AttemptMeta> | null;
  if (!m?.key || !m.amountCents || !m.customerId || !m.paymentMethodId || !m.userId) {
    throw new Error("top-up attempt without its details");
  }
  return m as AttemptMeta;
}

/** Locks the organisation's ledger until the transaction ends, creating it if missing. */
export async function lockLedger(
  tx: Pick<typeof prisma, "$queryRaw" | "creditLedger">,
  organizationId: string
): Promise<LockedLedger> {
  await tx.creditLedger.createMany({ data: [{ organizationId }], skipDuplicates: true });
  const [ledger] = await tx.$queryRaw<LockedLedger[]>`
    SELECT "id", "balanceCents", "lifetimeAddedCents" FROM "CreditLedger"
    WHERE "organizationId" = ${organizationId} FOR UPDATE`;
  return ledger;
}

/**
 * `refused`: paid, but not what was asked for. `ignored`: not a payment of an
 * attempt we know.
 */
export type Grant = "granted" | "already" | "refused" | "ignored";

export async function grantTopup(intent: Stripe.PaymentIntent): Promise<Grant> {
  const { kind, organizationId, topupId } = intent.metadata ?? {};
  if (kind !== "credits-topup" || !organizationId || intent.status !== "succeeded") return "ignored";
  const facts = { organizationId, paymentIntentId: intent.id };
  if (!topupId) {
    // Made before attempts were saved, and maybe credited then: the report covers it.
    logger.warn(facts, "[billing] top-up payment without an attempt; not credited here");
    return "ignored";
  }
  const where = { id: topupId, organizationId };
  if (!(await prisma.creditTransaction.findFirst({ where, select: { id: true } }))) {
    logger.error(facts, "[billing] top-up payment for an unknown attempt; not credited");
    return "ignored";
  }

  return prisma.$transaction(
    async (tx: Pick<typeof prisma, "$queryRaw" | "creditLedger" | "creditTransaction" | "auditLog" | "organization">) => {
      await lockLedger(tx, organizationId);
      const row = await tx.creditTransaction.findFirst({ where });
      if (!row) return "ignored";
      if (row.kind === TOPUP_KIND.paid) {
        if (row.ref !== intent.id) logger.error(facts, "[billing] second payment for one top-up attempt");
        return "already";
      }
      const asked = readAttempt(row.metadata);
      if (intent.currency !== "usd" || intent.amount_received !== asked.amountCents) {
        logger.error(
          { ...facts, asked: asked.amountCents, received: intent.amount_received, currency: intent.currency },
          "[billing] top-up paid with another amount or currency; not credited"
        );
        return "refused";
      }

      const amountCents = intent.amount_received;
      // Declined and expired attempts too: the money can arrive late.
      const { count } = await tx.creditTransaction.updateMany({
        where: { ...where, kind: { not: TOPUP_KIND.paid } },
        data: { kind: TOPUP_KIND.paid, amountCents, ref: intent.id },
      });
      if (count === 0) return "already";
      const ledger = await tx.creditLedger.update({
        where: { organizationId },
        data: { balanceCents: { increment: amountCents }, lifetimeAddedCents: { increment: amountCents } },
      });
      await tx.creditTransaction.updateMany({ where, data: { balanceAfterCents: ledger.balanceCents } });
      await tx.auditLog.create({
        data: {
          actorType: "TENANT",
          actorId: asked.userId,
          organizationId,
          action: "credits.topup",
          metadata: { amountCents, paymentIntentId: intent.id },
        },
      });
      const org = await tx.organization.findUnique({
        where: { id: organizationId },
        select: { gdprDeletedAt: true },
      });
      if (org?.gdprDeletedAt) {
        // An operator decides on a refund (D-011).
        await tx.auditLog.create({
          data: { actorType: "SYSTEM", actorId: "stripe", organizationId, action: "GDPR_LATE_TOPUP", target: intent.id },
        });
      }
      return "granted";
    }
  );
}

/** Only a pending attempt can be declined. False if it isn't pending any more. */
export async function declineTopup(
  organizationId: string,
  topupId: string,
  decline: { message?: string; code?: string }
): Promise<boolean> {
  const where = { id: topupId, organizationId, kind: TOPUP_KIND.pending };
  const row = await prisma.creditTransaction.findFirst({ where, select: { metadata: true } });
  if (!row) return false;
  const { count } = await prisma.creditTransaction.updateMany({
    where,
    data: {
      kind: TOPUP_KIND.declined,
      metadata: { ...readAttempt(row.metadata), declineMessage: decline.message, declineCode: decline.code },
    },
  });
  return count === 1;
}

async function readMetadata(paymentIntentId: string): Promise<Stripe.Metadata> {
  const stripe = await ensureStripe();
  const intent = await stripe.paymentIntents.retrieve(paymentIntentId, {}, { timeout: 10_000, maxNetworkRetries: 1 });
  return intent.metadata;
}

/**
 * Money of a top-up going back (refund, failed refund, dispute): one audit row
 * for an operator. The balance isn't changed. `metadata` is the payment's; without
 * it, a payment that isn't credited (yet) is read from Stripe.
 */
export async function recordTopupEvent(
  action: "credits.topup.refunded" | "credits.topup.refund_failed" | "credits.topup.disputed",
  paymentIntent: string | { id: string } | null | undefined,
  details: Record<string, string | number>,
  metadata?: Stripe.Metadata
): Promise<void> {
  const paymentIntentId = typeof paymentIntent === "string" ? paymentIntent : paymentIntent?.id;
  if (!paymentIntentId) return;
  const row = await prisma.creditTransaction.findFirst({
    where: { ref: paymentIntentId, kind: TOPUP_KIND.paid },
    select: { organizationId: true },
  });
  let organizationId = row?.organizationId;
  if (!organizationId) {
    const about = metadata ?? (await readMetadata(paymentIntentId));
    if (about.kind === "credits-topup") organizationId = about.organizationId;
  }
  if (!organizationId) return;
  // Errors are not swallowed: the event is then delivered again.
  await prisma.auditLog.create({
    data: { actorType: "SYSTEM", actorId: "stripe", organizationId, action, target: paymentIntentId, metadata: details },
  });
}

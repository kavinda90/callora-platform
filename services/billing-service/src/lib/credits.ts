import type Stripe from "stripe";
import { prisma, logger } from "@callora/shared";
import { ensureStripe } from "../services/stripe.js";

/**
 * Credit is added here and nowhere else, for the top-up route and the webhook
 * alike (CAL-091). One `CreditTransaction` row is one attempt: its change to
 * `TOPUP` is the one moment when the balance grows. A refund made in Stripe takes
 * its part off again with a `REFUND` row (CAL-235).
 */

export const TOPUP_KIND = {
  pending: "TOPUP_PENDING",
  paid: "TOPUP",
  declined: "TOPUP_DECLINED",
  expired: "TOPUP_EXPIRED",
} as const;

export const REFUND_KIND = "REFUND";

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

async function readPayment(paymentIntentId: string): Promise<Stripe.PaymentIntent> {
  const stripe = await ensureStripe();
  return stripe.paymentIntents.retrieve(paymentIntentId, {}, { timeout: 10_000, maxNetworkRetries: 1 });
}

const paidTopup = (paymentIntentId: string): Promise<{ organizationId: string } | null> =>
  prisma.creditTransaction.findFirst({
    where: { ref: paymentIntentId, kind: TOPUP_KIND.paid },
    select: { organizationId: true },
  });

/**
 * Takes the refunded part of a top-up off the balance, which may go below zero.
 * Stripe sends the total refunded so far, so repeated and late events take nothing
 * twice. A top-up that was never credited only gets an audit row.
 */
export async function applyRefund(charge: Stripe.Charge): Promise<void> {
  const paymentIntentId = typeof charge.payment_intent === "string" ? charge.payment_intent : charge.payment_intent?.id;
  if (!paymentIntentId) return;
  let paid = await paidTopup(paymentIntentId);
  let about = charge.metadata;
  if (!paid) {
    // The payment decides whether it is a top-up: the charge's copy can be edited alone.
    const payment = await readPayment(paymentIntentId);
    about = payment.metadata;
    // The refund came before the credit: the credit first, or it would be added later.
    await grantTopup(payment);
    paid = await paidTopup(paymentIntentId);
  }
  const details = { amountRefundedCents: charge.amount_refunded };
  if (!paid) return recordTopupEvent("credits.topup.refunded", paymentIntentId, details, about);

  const { organizationId } = paid;
  await prisma.$transaction(
    async (tx: Pick<typeof prisma, "$queryRaw" | "creditLedger" | "creditTransaction" | "auditLog">) => {
      const ledger = await lockLedger(tx, organizationId);
      const rows: { kind: string; amountCents: number }[] = await tx.creditTransaction.findMany({
        where: { organizationId, ref: paymentIntentId, kind: { in: [TOPUP_KIND.paid, REFUND_KIND] } },
        select: { kind: true, amountCents: true },
      });
      const sum = (kind: string) => rows.filter((r) => r.kind === kind).reduce((n, r) => n + r.amountCents, 0);
      // Never more than was credited. The rows of earlier refunds are negative.
      const amountCents = Math.min(charge.amount_refunded, sum(TOPUP_KIND.paid)) + sum(REFUND_KIND);
      if (amountCents <= 0) return;

      const { balanceCents } = await tx.creditLedger.update({
        where: { organizationId },
        data: { balanceCents: { decrement: amountCents } },
      });
      await tx.creditTransaction.create({
        data: {
          ledgerId: ledger.id,
          organizationId,
          kind: REFUND_KIND,
          amountCents: -amountCents,
          balanceAfterCents: balanceCents,
          ref: paymentIntentId,
        },
      });
      await tx.auditLog.create({
        data: {
          actorType: "SYSTEM",
          actorId: "stripe",
          organizationId,
          action: "credits.topup.refunded",
          target: paymentIntentId,
          metadata: { ...details, takenOffCents: amountCents },
        },
      });
    }
  );
}

/**
 * Money of a top-up going back without a change to the balance (failed refund,
 * dispute, refund of a top-up that isn't credited): one audit row for an operator.
 * `metadata` is the payment's; without it, a payment that isn't credited (yet) is
 * read from Stripe.
 */
export async function recordTopupEvent(
  action: "credits.topup.refunded" | "credits.topup.refund_failed" | "credits.topup.disputed",
  paymentIntent: string | { id: string } | null | undefined,
  details: Record<string, string | number>,
  metadata?: Stripe.Metadata
): Promise<void> {
  const paymentIntentId = typeof paymentIntent === "string" ? paymentIntent : paymentIntent?.id;
  if (!paymentIntentId) return;
  let organizationId = (await paidTopup(paymentIntentId))?.organizationId;
  if (!organizationId) {
    const about = metadata ?? (await readPayment(paymentIntentId)).metadata;
    if (about.kind === "credits-topup") organizationId = about.organizationId;
  }
  if (!organizationId) return;
  // Errors are not swallowed: the event is then delivered again.
  await prisma.auditLog.create({
    data: { actorType: "SYSTEM", actorId: "stripe", organizationId, action, target: paymentIntentId, metadata: details },
  });
}

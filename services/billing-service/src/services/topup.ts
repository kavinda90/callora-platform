import type Stripe from "stripe";
import { prisma, timeVendorCall } from "@callora/shared";
import { ensureStripe, publicStripeMessage, stripeErrorForLog } from "./stripe.js";
import {
  TOPUP_KIND,
  declineTopup,
  grantTopup,
  lockLedger,
  readAttempt,
  type AttemptMeta,
} from "../lib/credits.js";

/**
 * A top-up is charged once, however often its key is sent (CAL-091). The attempt
 * is saved before the card is charged, and a retry looks for the payment first.
 */

const READ = { timeout: 5_000, maxNetworkRetries: 1 };
const CHARGE = { timeout: 25_000, maxNetworkRetries: 1 };
const WRITE = { timeout: 10_000, maxNetworkRetries: 0 };
/** Stripe may forget a key after 24 hours, and would then charge again. */
const KEY_MAX_AGE_MS = 23 * 60 * 60 * 1000;
/** Nothing is sent in the last hour, so no request is still running when a key expires. */
const SEND_MAX_AGE_MS = 22 * 60 * 60 * 1000;
/** Between our clock and Stripe's. */
const CLOCK_SLACK_S = 60 * 60;

export interface TopupAnswer {
  http: number;
  body: Record<string, unknown>;
}

const UNCONFIRMED = "We couldn't confirm this payment yet. Press the button again to check. You won't be charged twice.";
const DECLINED = "The payment didn't go through and nothing was charged. Please check your card.";
const EXPIRED = "This payment didn't go through and has expired. Please try again.";

const pending = (): TopupAnswer => ({ http: 202, body: { status: "pending", error: UNCONFIRMED } });
const succeeded = (paymentIntentId: string | null, alreadyApplied: boolean): TopupAnswer => ({
  http: 200,
  body: {
    status: "succeeded",
    paymentIntentId: paymentIntentId ?? undefined,
    alreadyApplied: alreadyApplied || undefined,
  },
});

interface Attempt {
  id: string;
  organizationId: string;
  createdAt: Date;
  meta: AttemptMeta;
  /** Saved by an earlier request, which may have charged. */
  existed: boolean;
}

interface Row {
  kind: string;
  ref: string | null;
  metadata: unknown;
}

/** The answer for an attempt whose outcome is stored. */
function stored(row: Row): TopupAnswer {
  if (row.kind === TOPUP_KIND.paid) return succeeded(row.ref, true);
  if (row.kind === TOPUP_KIND.expired) return { http: 422, body: { status: "expired", error: EXPIRED } };
  if (row.kind === TOPUP_KIND.declined) {
    const { declineMessage, declineCode } = readAttempt(row.metadata);
    return { http: 422, body: { status: "declined", error: declineMessage ?? DECLINED, code: declineCode } };
  }
  return pending();
}

export interface TopupRequest {
  organizationId: string;
  userId: string;
  amountCents: number;
  key: string;
  /** Onboarding: charge only an organisation that never had credit added. */
  firstTopUp: boolean;
}

/** Never throws: after any failure the browser keeps its key and asks again. */
export async function topUp(request: TopupRequest): Promise<TopupAnswer> {
  const { organizationId } = request;
  try {
    // Before anything is saved: without a key for Stripe nothing can be charged.
    const stripe = await ensureStripe();
    const started = await start(request);
    if ("answer" in started) return started.answer;
    return await charge(stripe, started.attempt);
  } catch (err) {
    console.error("[billing] topup failed:", { ...stripeErrorForLog(err), organizationId });
    return pending();
  }
}

/** One short transaction with no Stripe call: find the attempt, or save a new one. */
async function start(request: TopupRequest): Promise<{ attempt: Attempt } | { answer: TopupAnswer }> {
  const { organizationId, userId, amountCents, firstTopUp } = request;
  const key = request.key.toLowerCase();
  const id = `topup:${organizationId}:${key}`;

  return prisma.$transaction(
    async (tx: Pick<typeof prisma, "$queryRaw" | "creditLedger" | "creditTransaction" | "tenantProvisioning">) => {
      const ledger = await lockLedger(tx, organizationId);

      const row = await tx.creditTransaction.findFirst({ where: { id, organizationId } });
      if (row) {
        const meta = readAttempt(row.metadata);
        if (meta.amountCents !== amountCents) {
          return {
            answer: {
              http: 409,
              body: {
                error: "topup_amount_mismatch",
                explanation: "This payment was started with another amount. Nothing was charged now. Please try again.",
              },
            },
          };
        }
        if (row.kind !== TOPUP_KIND.pending) return { answer: stored(row) };
        return { attempt: { id, organizationId, createdAt: row.createdAt, meta, existed: true } };
      }

      const open = await tx.creditTransaction.findFirst({
        where: { organizationId, kind: TOPUP_KIND.pending },
      });
      if (open) {
        const meta = readAttempt(open.metadata);
        return {
          answer: {
            http: 409,
            body: {
              error: "topup_unfinished",
              key: meta.key,
              amountCents: meta.amountCents,
              explanation: "An earlier top-up isn't confirmed yet. Nothing was charged now.",
            },
          },
        };
      }

      if (firstTopUp && ledger.lifetimeAddedCents > 0) return { answer: succeeded(null, true) };

      const card = await tx.tenantProvisioning.findUnique({ where: { organizationId } });
      if (!card?.stripeCustomerId || !card.defaultPaymentMethodId) {
        return {
          answer: { http: 400, body: { error: "No payment method on file. Run /credits/payment-method first." } },
        };
      }
      const meta: AttemptMeta = {
        key,
        amountCents,
        customerId: card.stripeCustomerId,
        paymentMethodId: card.defaultPaymentMethodId,
        userId,
      };
      const createdAt = new Date();
      await tx.creditTransaction.create({
        data: {
          id,
          ledgerId: ledger.id,
          organizationId,
          kind: TOPUP_KIND.pending,
          amountCents: 0,
          balanceAfterCents: ledger.balanceCents,
          metadata: meta,
          createdAt,
        },
      });
      return { attempt: { id, organizationId, createdAt, meta, existed: false } };
    }
  );
}

/** A list, not a search: Stripe's search can lag behind. */
async function findPayment(stripe: Stripe, attempt: Attempt): Promise<Stripe.PaymentIntent | null> {
  let found: Stripe.PaymentIntent | null = null;
  try {
    const list = stripe.paymentIntents.list(
      {
        customer: attempt.meta.customerId,
        created: { gte: Math.floor(attempt.createdAt.getTime() / 1000) - CLOCK_SLACK_S },
        limit: 100,
      },
      READ
    );
    for await (const intent of list) {
      if (intent.metadata?.topupId !== attempt.id) continue;
      if (intent.status === "succeeded") return intent;
      found = intent;
    }
  } catch (err) {
    // A customer that Stripe doesn't have has no payments, and can't be charged.
    if ((err as { code?: unknown })?.code !== "resource_missing") throw err;
    // Or it was deleted after paying, or this is another Stripe account.
    console.error("[billing] topup: Stripe doesn't have this customer:", {
      organizationId: attempt.organizationId,
      topupId: attempt.id,
    });
  }
  return found;
}

async function charge(stripe: Stripe, attempt: Attempt): Promise<TopupAnswer> {
  const { id, organizationId, meta, existed } = attempt;

  if (existed) {
    const earlier = await findPayment(stripe, attempt);
    if (earlier) return settle(stripe, attempt, earlier);
    const age = Date.now() - attempt.createdAt.getTime();
    if (age > KEY_MAX_AGE_MS) {
      await prisma.creditTransaction.updateMany({
        where: { id, organizationId, kind: TOPUP_KIND.pending },
        data: { kind: TOPUP_KIND.expired },
      });
      return current(attempt);
    }
    if (age > SEND_MAX_AGE_MS) return pending();
  }

  let intent: Stripe.PaymentIntent;
  try {
    intent = await timeVendorCall("stripe", "paymentIntents.create", () =>
      stripe.paymentIntents.create(
        {
          amount: meta.amountCents,
          currency: "usd",
          customer: meta.customerId,
          payment_method: meta.paymentMethodId,
          off_session: true,
          confirm: true,
          metadata: { organizationId, kind: "credits-topup", topupId: id },
        },
        // Ours, never the browser's alone.
        { ...CHARGE, idempotencyKey: id }
      )
    );
  } catch (err) {
    console.error("[billing] topup failed:", { ...stripeErrorForLog(err), organizationId });
    const e = err as { type?: unknown; code?: unknown; statusCode?: unknown };
    if (e.type === "StripeCardError") {
      const code = typeof e.code === "string" ? e.code : undefined;
      return decline(attempt, { message: publicStripeMessage(err), code });
    }
    // A request refused as invalid charged nothing. Only the first one shows that:
    // on a retry an earlier request may have charged.
    const invalid = e.type === "StripeInvalidRequestError" && (e.statusCode === 400 || e.statusCode === 404);
    return invalid && !existed ? decline(attempt, {}) : pending();
  }
  return settle(stripe, attempt, intent);
}

async function settle(stripe: Stripe, attempt: Attempt, intent: Stripe.PaymentIntent): Promise<TopupAnswer> {
  switch (intent.status) {
    case "succeeded": {
      const grant = await grantTopup(intent);
      if (grant === "granted") return succeeded(intent.id, false);
      // Credited meanwhile. For a request that made the payment that is no news.
      if (grant === "already") return succeeded(intent.id, attempt.existed);
      return pending();
    }
    case "requires_action":
    case "requires_confirmation":
      // So that it can't succeed later. If this fails, the attempt stays pending.
      await stripe.paymentIntents.cancel(intent.id, {}, WRITE);
      return decline(attempt, {
        message: "Your bank wants you to confirm this card payment, which isn't supported yet. Nothing was charged.",
        code: "authentication_required",
      });
    case "requires_payment_method":
    case "canceled": {
      // As above: the request that made it may still be running.
      if (intent.status !== "canceled") await stripe.paymentIntents.cancel(intent.id, {}, WRITE);
      const error = intent.last_payment_error;
      const message = error?.type === "card_error" ? error.message : undefined;
      return decline(attempt, { message, code: message ? error?.code : undefined });
    }
    default:
      return pending();
  }
}

async function decline(attempt: Attempt, why: { message?: string; code?: string }): Promise<TopupAnswer> {
  await declineTopup(attempt.organizationId, attempt.id, why);
  // The webhook may have been first, with either outcome.
  return current(attempt);
}

async function current({ id, organizationId }: Attempt): Promise<TopupAnswer> {
  const row = await prisma.creditTransaction.findFirst({ where: { id, organizationId } });
  return row ? stored(row) : pending();
}

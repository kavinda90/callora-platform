/**
 * CAL-076 — what a free trial may use in its whole life, whatever the calendar
 * month, so that it costs Callora at most $10. Constants on purpose: no setting
 * changes them. An operator still can, for one customer and with an audit row:
 * by crediting calls, or by making the account ACTIVE and then TRIAL again.
 *
 *   25 calls × 2 minutes × 15 cents  $7.50   (holds up to 16 cents a minute)
 *   searches, AI, customer's emails  $1.50   (`otherCents`, kept in SpendCap)
 *   Callora's own emails             $0.50
 */
import type { OrgStatus, Prisma, SubStatus } from "../prisma/generated/index.js";

export const TRIAL_LIMITS = {
  calls: 25,
  leads: 50,
  callSeconds: 120,
  /** More than this for one call means that the price per minute has changed. */
  callCents: 30,
  /** The phone line, about 1.4 cents a minute to the US and Canada. Vapi doesn't report it. */
  lineCents: 3,
  otherCents: 150,
} as const;

type SubState = { status: SubStatus; stripeSubscriptionId: string | null };

/** No plan was ever paid for with this subscription. A trial at Stripe has an id. */
export function neverPaid(sub: SubState): boolean {
  return sub.status === "INCOMPLETE" || (sub.status === "TRIALING" && !sub.stripeSubscriptionId);
}

/** `neverPaid` as a filter on Subscription. */
export const NEVER_PAID = {
  OR: [{ status: "INCOMPLETE" }, { status: "TRIALING", stripeSubscriptionId: null }],
} satisfies Prisma.SubscriptionWhereInput;

/** Paused because the trial is over, and not because money is owed. */
export function trialEnded(org: { status: OrgStatus }, sub: SubState | null | undefined): boolean {
  return org.status === "PAST_DUE" && !!sub && neverPaid(sub);
}

/**
 * Whether the trial's limits apply. Also for a paused trial, because some work
 * after a call goes on while blocked. Never for ACTIVE: that is how an operator
 * gives someone free access.
 */
export function onTrialMoney(org: { status: OrgStatus }, sub: SubState | null | undefined): boolean {
  if (org.status === "TRIAL") return true;
  return (org.status === "PAST_DUE" || org.status === "SUSPENDED") && !!sub && neverPaid(sub);
}

/** Calls and leads of the organisation's whole life. Calls that Vapi refused were given back. */
export async function trialUsage(
  db: Pick<Prisma.TransactionClient, "usageRecord">,
  organizationId: string
): Promise<{ calls: number; leads: number }> {
  const { _sum } = await db.usageRecord.aggregate({
    where: { organizationId },
    _sum: { callsMade: true, leadsScraped: true },
  });
  return { calls: _sum.callsMade ?? 0, leads: _sum.leadsScraped ?? 0 };
}

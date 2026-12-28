import Link from "next/link";
import { getCredits, getTransactions } from "@/app/actions/billing";
import { getBillingStatus } from "@/app/actions/billing-status";
import { getPlanStatus } from "@/app/actions/plan";
import PaygBillingControls from "@/components/payg-billing-controls";
import ChoosePlan from "@/components/choose-plan";
import PlanControls from "@/components/plan-controls";
import BlockedActions from "../blocked-actions";

/**
 * Phase 5 Agent M7 — PAYG-first billing dashboard.
 *
 * Replaces the old plan-list / Stripe-Portal-only page. Subscription
 * subroutes (dunning, portal, upgrade) keep their own URLs so this page
 * focuses on what every PAYG tenant needs: balance, top-up, transactions,
 * auto-recharge.
 */

function dollars(cents: number): string {
  const sign = cents < 0 ? "-" : "";
  return `${sign}$${(Math.abs(cents) / 100).toFixed(2)}`;
}

function statusPill(
  balanceCents: number,
  isOutOfCredits: boolean,
  thresholdCents: number
) {
  if (isOutOfCredits) {
    return (
      <span className="ml-3 px-2 py-0.5 rounded-full text-xs font-semibold bg-red-600 text-white">
        OUT OF CREDITS
      </span>
    );
  }
  // Below zero after a refund (CAL-235).
  if (balanceCents !== 0 && balanceCents < thresholdCents) {
    return (
      <span className="ml-3 px-2 py-0.5 rounded-full text-xs font-semibold bg-amber-500 text-amber-950">
        LOW BALANCE
      </span>
    );
  }
  return (
    <span className="ml-3 px-2 py-0.5 rounded-full text-xs font-semibold bg-emerald-600 text-white">
      ACTIVE
    </span>
  );
}

export default async function BillingPage({
  searchParams,
}: {
  searchParams: Promise<{ portal?: string; success?: string }>;
}) {
  const { portal, success } = await searchParams;
  const [credits, transactions, status, plan] = await Promise.all([
    getCredits(),
    getTransactions(undefined, 50),
    getBillingStatus(),
    getPlanStatus(),
  ]);

  if (!credits) {
    return (
      <div className="p-8">
        <h1 className="text-3xl font-bold mb-2">Billing</h1>
        <p className="text-ink-500">Unable to load billing data. Please sign in or try again.</p>
      </div>
    );
  }

  const thresholdCents = status?.lowBalanceThresholdCents ?? 1000;
  const isOutOfCredits = status?.payg?.isOutOfCredits ?? false;

  return (
    <div className="p-8 space-y-8 max-w-5xl">
      <div className="flex items-baseline justify-between">
        <h1 className="text-3xl font-bold">Billing</h1>
        <div className="text-xs text-ink-500 space-x-3">
          {/* A form, not a link: the route only takes POST. */}
          <form action="/billing/portal" method="post" className="inline">
            <button type="submit" className="underline hover:text-ink-900">
              Customer portal
            </button>
          </form>
          <Link href="/billing/dunning" className="underline hover:text-ink-900">
            Payment issues
          </Link>
        </div>
      </div>

      {portal === "unavailable" && (
        <p role="alert" className="rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-700">
          The customer portal couldn&apos;t be opened. Only admins can open it, once a card or
          payment has been set up. Please try again later or email hello@callora.ai.
        </p>
      )}

      {plan?.current ? (
        <PlanControls plan={plan} />
      ) : success ? (
        <div className="space-y-4 rounded-xl border border-ink-200 bg-white p-6">
          <p role="status" className="text-sm">
            Thank you. Your plan starts as soon as Stripe confirms the payment, usually within a minute.
          </p>
          {/* Stripe's news of the payment can be late or lost, so the page asks for it. */}
          <BlockedActions trial justPaid />
        </div>
      ) : (
        plan && plan.choices.length > 0 && <ChoosePlan choices={plan.choices} />
      )}

      {/* Balance card */}
      <div className="rounded-xl border border-ink-200 bg-white p-6">
        <div className="flex items-baseline">
          <span className="text-sm text-ink-500">Credit balance</span>
          {statusPill(credits.balanceCents, isOutOfCredits, thresholdCents)}
        </div>
        <div className="text-5xl font-bold mt-2">
          {dollars(credits.balanceCents)}
        </div>
        <div className="mt-1 text-xs text-ink-500">
          Low-balance alert at {dollars(thresholdCents)}.
        </div>
        <div className="mt-6">
          <PaygBillingControls credits={credits} />
        </div>
      </div>

      {/* Transactions */}
      <section>
        <h2 className="text-xl font-semibold mb-3">Recent transactions</h2>
        <div className="rounded-xl border border-ink-200 bg-white overflow-hidden">
          {!transactions || transactions.transactions.length === 0 ? (
            <p className="p-6 text-ink-500 text-sm">No transactions yet.</p>
          ) : (
            <table className="w-full text-sm">
              <thead className="bg-ink-50">
                <tr>
                  <th className="text-left p-3 font-medium text-ink-500">Date</th>
                  <th className="text-left p-3 font-medium text-ink-500">Type</th>
                  <th className="text-right p-3 font-medium text-ink-500">Amount</th>
                  <th className="text-right p-3 font-medium text-ink-500">Balance after</th>
                </tr>
              </thead>
              <tbody>
                {transactions.transactions.map((tx) => (
                  <tr key={tx.id} className="border-t border-ink-200">
                    <td className="p-3 text-ink-500">
                      {new Date(tx.createdAt).toLocaleString()}
                    </td>
                    <td className="p-3">{tx.display}</td>
                    <td
                      className={`p-3 text-right font-mono ${
                        tx.amountCents < 0 ? "text-red-700" : "text-emerald-700"
                      }`}
                    >
                      {dollars(tx.amountCents)}
                    </td>
                    <td className="p-3 text-right font-mono text-ink-500">
                      {dollars(tx.balanceAfterCents)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
        {transactions?.nextCursor && (
          <p className="text-xs text-ink-500 mt-2">
            Showing latest 50 transactions. Older entries are available via
            the customer portal.
          </p>
        )}
      </section>

      <p className="text-xs text-ink-500">
        <Link href="/privacy" className="underline hover:text-ink-900">
          View our Privacy Policy
        </Link>{" "}
        to understand how payment data is handled.
      </p>
    </div>
  );
}

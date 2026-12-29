"use client";

import { useState, useTransition } from "react";
import { unstable_rethrow } from "next/navigation";
import { startCheckout, type PaidTier, type PlanChoice } from "@/app/actions/plan";
import { Button } from "@/components/ui/button";

/** Buying the first plan: opens Stripe's payment page (CAL-264). */
/** calling-service refuses calls after these: services/planMinutes.ts. */
const CALL_MINUTES: Partial<Record<PaidTier, number>> = { STARTER: 600, PRO: 2_000 };

export default function ChoosePlan({ choices }: { choices: PlanChoice[] }) {
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);

  const choose = (tier: PaidTier) => {
    setError(null);
    startTransition(async () => {
      try {
        const answer = await startCheckout(tier);
        if ("error" in answer) setError(answer.error);
        else window.location.assign(answer.data.url);
      } catch (err) {
        // A dead session redirects by throwing.
        unstable_rethrow(err);
        setError("We couldn't open the payment page. Please try again later.");
      }
    });
  };

  return (
    <section className="rounded-xl border border-ink-200 bg-white p-6 space-y-4">
      <div>
        <h2 className="text-xl font-semibold">Choose a plan</h2>
        <p className="mt-1 text-sm text-ink-500">You pay on Stripe&apos;s page. Prices are in US dollars, plus tax and any charges by use.</p>
      </div>
      <ul className="grid gap-4 sm:grid-cols-2">
        {choices.map((plan) => (
          <li key={plan.tier} className="rounded-lg border border-ink-200 p-4 space-y-3">
            <div>
              <h3 className="font-semibold">{plan.name}</h3>
              <p className="text-2xl font-bold">
                ${plan.priceCents / 100} <span className="text-sm font-normal text-ink-500">per month</span>
              </p>
              <p className="mt-1 text-sm text-ink-500">
                {plan.monthlyCallQuota.toLocaleString("en-US")} calls
                {CALL_MINUTES[plan.tier] ? ` (up to ${CALL_MINUTES[plan.tier]?.toLocaleString("en-US")} minutes)` : ""} and {plan.monthlyLeadQuota.toLocaleString("en-US")} leads a month,{" "}
                {plan.seatLimit === 1 ? "one person" : `up to ${plan.seatLimit} people`}
              </p>
            </div>
            <Button type="button" onClick={() => choose(plan.tier)} disabled={pending}>
              Choose {plan.name}
            </Button>
          </li>
        ))}
      </ul>
      {error && (
        <p role="alert" className="text-sm text-red-700">
          {error}
        </p>
      )}
    </section>
  );
}

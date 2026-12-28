"use client";

import { useSearchParams } from "next/navigation";
import ChoosePlan from "@/components/choose-plan";
import type { PlanChoice } from "@/app/actions/plan";
import BlockedActions from "./blocked-actions";

/** A trial that is over: the plans, or after paying, a check until the account opens (CAL-076). */
export default function ChooseAfterTrial({ choices }: { choices: PlanChoice[] }) {
  const paid = useSearchParams().has("success");

  return (
    <div className="mt-6 space-y-4">
      {paid ? (
        <p role="status" className="text-sm text-ink-700">
          Thank you. Your account opens as soon as Stripe confirms the payment, usually within a minute.
        </p>
      ) : (
        <ChoosePlan choices={choices} />
      )}
      <BlockedActions trial justPaid={paid} />
    </div>
  );
}

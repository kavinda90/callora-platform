"use client";

import { useState, useTransition } from "react";
import {
  changePlan,
  keepCurrentPlan,
  previewPlanChange,
  type PaidTier,
  type PlanPreview,
  type PlanStatus,
} from "@/app/actions/plan";
import { ConfirmationModal } from "@/components/confirmation-modal";
import { Button } from "@/components/ui/button";
import { planLimitTexts } from "@/lib/plan-limits";

const money = (amount: number, currency: string) => {
  const format = new Intl.NumberFormat("en-US", { style: "currency", currency });
  // Some currencies have no cents.
  return format.format(amount / 10 ** (format.resolvedOptions().maximumFractionDigits ?? 2));
};
// The same on the server and in the browser, whatever their time zones.
const day = (iso: string) =>
  new Date(iso).toLocaleDateString("en-US", { dateStyle: "long", timeZone: "UTC" });

/** The plan paid for, and changing it (CAL-205). */
export default function PlanControls({ plan }: { plan: PlanStatus }) {
  const [pending, startTransition] = useTransition();
  const [preview, setPreview] = useState<PlanPreview | null>(null);
  const [note, setNote] = useState<{ text: string; failed: boolean } | null>(null);
  const { current, interval, scheduled, cancelsAt } = plan;

  const choose = (tier: PaidTier) => {
    setNote(null);
    startTransition(async () => {
      const answer = await previewPlanChange(tier);
      if ("error" in answer) setNote({ text: answer.error, failed: true });
      else setPreview(answer.data);
    });
  };

  const confirm = () => {
    if (!preview) return;
    startTransition(async () => {
      const answer = await changePlan(preview);
      setPreview(null);
      setNote(
        "error" in answer
          ? { text: answer.error, failed: true }
          : {
              text:
                preview.kind === "upgrade"
                  ? `You're now on ${preview.name}.`
                  : `You'll move to ${preview.name} on ${day(preview.periodEnd)}.`,
              failed: false,
            }
      );
    });
  };

  const keep = () => {
    setNote(null);
    startTransition(async () => {
      const answer = await keepCurrentPlan();
      setNote("error" in answer ? { text: answer.error, failed: true } : { text: `You're staying on ${current.name}.`, failed: false });
    });
  };

  const message =
    preview?.kind === "upgrade"
      ? `We'll charge your card ${money(preview.amountDue, preview.currency)} now for the rest of this billing period, including any usage so far. From ${day(preview.periodEnd)} you'll pay ${money(preview.newAmount, preview.currency)} per ${interval}, plus usage and tax, less any discount. Your new limits apply once the payment succeeds.`
      : preview &&
        `You keep ${current.name} until ${day(preview.periodEnd)}. From then on you'll pay ${money(preview.newAmount, preview.currency)} per ${interval}, plus usage and tax, less any discount, and the lower limits apply. If you have more people than the new plan allows, everyone keeps access, but you can't invite anyone. Nothing is charged now.`;

  return (
    <div className="rounded-xl border border-ink-200 bg-white p-6 space-y-4">
      <div>
        <span className="text-sm text-ink-500">Your plan</span>
        <div className="text-2xl font-bold mt-1">
          {current.name}{" "}
          <span className="text-sm font-normal text-ink-500">
            {money(current.amount, current.currency)} per {interval}
          </span>
        </div>
      </div>

      {cancelsAt ? (
        <p className="text-sm">
          Your subscription ends on {day(cancelsAt)}. To change plan, renew it in the customer portal first.
        </p>
      ) : scheduled ? (
        <div className="space-y-3">
          <p className="text-sm">
            You&apos;ll move to {scheduled.name ?? "another plan"} on {day(scheduled.at)}. To choose another plan, keep {current.name}{" "}
            first. You can cancel your subscription in the customer portal.
          </p>
          <Button type="button" variant="outline" onClick={keep} disabled={pending}>
            Keep {current.name}
          </Button>
        </div>
      ) : (
        <div className="grid gap-4 sm:grid-cols-2">
          {plan.options.map((option) => (
            <div key={option.tier} className="space-y-3">
              <p className="text-sm font-medium">{option.name}, each month:</p>
              <ul className="list-disc pl-5 text-sm text-ink-500">
                {planLimitTexts(option.limits).map((text) => (
                  <li key={text}>{text}</li>
                ))}
              </ul>
              <Button
                type="button"
                variant={option.kind === "upgrade" ? "default" : "outline"}
                onClick={() => choose(option.tier)}
                disabled={pending}
              >
                {option.kind === "upgrade" ? "Upgrade" : "Switch"} to {option.name} ({money(option.amount, current.currency)} per {interval})
              </Button>
            </div>
          ))}
        </div>
      )}

      {note && (
        <p role={note.failed ? "alert" : "status"} className={note.failed ? "text-sm text-red-700" : "text-sm text-emerald-700"}>
          {note.text}
        </p>
      )}

      <ConfirmationModal
        isOpen={preview !== null}
        onClose={() => {
          if (!pending) setPreview(null);
        }}
        onConfirm={confirm}
        title={preview ? `${preview.kind === "upgrade" ? "Upgrade" : "Switch"} to ${preview.name}?` : ""}
        message={message ?? ""}
        confirmText={
          preview?.kind === "upgrade" ? `Pay ${money(preview.amountDue, preview.currency)} and upgrade` : "Switch plan"
        }
        isLoading={pending}
      />
    </div>
  );
}

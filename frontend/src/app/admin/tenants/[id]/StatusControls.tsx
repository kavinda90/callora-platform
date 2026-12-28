"use client";
import { useState } from "react";
import { useRouter } from "next/navigation";
import { platformPatch } from "../../actions/platformProxy";
import { Button } from "@/components/ui/button";

const STATUSES = ["TRIAL", "ACTIVE", "PAST_DUE", "SUSPENDED", "CANCELED"];

export default function StatusControls({
  orgId,
  currentStatus,
  plans,
  currentPlanId,
}: {
  orgId: string;
  currentStatus: string;
  plans: any[];
  currentPlanId?: string;
}) {
  const router = useRouter();
  const [status, setStatus] = useState(currentStatus);
  const [planId, setPlanId] = useState(currentPlanId ?? "");
  const [busy, setBusy] = useState(false);
  const [trialDays, setTrialDays] = useState("14");

  async function save(path: string, body: any) {
    setBusy(true);
    let r = await platformPatch(path, body);
    if (
      !r.ok &&
      r.error.includes("subscription_mismatch") &&
      window.confirm("This customer's subscription is overdue or cancelled. Give them access anyway?")
    ) {
      r = await platformPatch(path, { ...body, confirm: true });
    }
    setBusy(false);
    if (!r.ok) alert(r.error);
    else router.refresh();
  }

  return (
    <div className="bg-white rounded-xl p-4 space-y-4">
      <h2 className="text-lg font-semibold">Controls</h2>
      <div className="flex gap-2 items-center">
        <label className="text-sm text-ink-500 w-20">Status</label>
        <select
          className="bg-ink-50 p-2 rounded"
          value={status}
          onChange={(e) => setStatus(e.target.value)}
        >
          {STATUSES.map((s) => (
            <option key={s}>{s}</option>
          ))}
        </select>
        {status === "TRIAL" && (
          <label className="text-sm text-ink-500">
            ends in{" "}
            <input
              type="number"
              min={1}
              max={30}
              className="w-16 rounded bg-ink-50 p-2 text-ink-900"
              value={trialDays}
              onChange={(e) => setTrialDays(e.target.value)}
            />{" "}
            days. This gives time, not more calls or leads. Not for a customer who had a plan: use ACTIVE.
          </label>
        )}
        <Button
          disabled={busy}
          onClick={() =>
            save(`/organizations/${orgId}/status`, status === "TRIAL" ? { status, trialDays: Number(trialDays) } : { status })
          }
        >
          Apply Status
        </Button>
      </div>
      <div className="flex gap-2 items-center">
        <label className="text-sm text-ink-500 w-20">Plan</label>
        <select
          className="bg-ink-50 p-2 rounded"
          value={planId}
          onChange={(e) => setPlanId(e.target.value)}
        >
          <option value="">—</option>
          {plans.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name} ({p.tier})
            </option>
          ))}
        </select>
        <Button
          disabled={busy || !planId}
          onClick={() => save(`/organizations/${orgId}/plan`, { planId })}
        >
          Apply Plan
        </Button>
      </div>
    </div>
  );
}

"use client";

import { useState, useTransition } from "react";
import { unstable_rethrow, useRouter } from "next/navigation";
import { CreditCard, RefreshCw } from "lucide-react";
import { openBillingPortal, syncBilling, type SyncResult } from "@/app/actions/billing-status";
import { Button } from "@/components/ui/button";

/** What to say if the screen is still there after "check again". */
function checkMessage(result: SyncResult): string | null {
  if (!result.ok) {
    if (result.reason === "not-admin") return "Only an admin of your organisation can do this.";
    if (result.reason === "busy") return "You've checked a few times. Please wait a minute and try again.";
    return "We couldn't check with Stripe just now. Please try again in a minute.";
  }
  if (result.orgStatus !== "PAST_DUE") return null;
  return result.synced
    ? "Stripe hasn't confirmed the payment yet. Please try again in a minute."
    : "We can't check this one automatically. If you have paid, email hello@callora.ai and we will restore your access.";
}

export default function BlockedActions() {
  const [pending, startTransition] = useTransition();
  const [action, setAction] = useState<"portal" | "check" | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const router = useRouter();

  const openPortal = () => {
    setAction("portal");
    setMessage(null);
    startTransition(async () => {
      try {
        const result = await openBillingPortal();
        if (result.url) window.location.assign(result.url);
        else setMessage(result.error ?? "We couldn't open the billing portal.");
      } catch (err) {
        // A dead session redirects by throwing.
        unstable_rethrow(err);
        setMessage("We couldn't open the billing portal. Please try again later.");
      }
    });
  };

  const checkAgain = () => {
    setAction("check");
    setMessage(null);
    startTransition(async () => {
      try {
        const result = await syncBilling();
        setMessage(checkMessage(result));
      } catch (err) {
        unstable_rethrow(err);
        setMessage("We couldn't check just now. Please try again in a minute.");
        return;
      }
      // Whatever the answer: the payment may already have come through.
      router.refresh();
    });
  };

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap gap-3">
        <Button type="button" variant="outline" onClick={openPortal} disabled={pending}>
          <CreditCard aria-hidden />
          {pending && action === "portal" ? "Opening..." : "Manage card and invoices"}
        </Button>
        <Button type="button" variant="outline" onClick={checkAgain} disabled={pending}>
          <RefreshCw aria-hidden />
          {pending && action === "check" ? "Checking..." : "I've paid, check again"}
        </Button>
      </div>
      {message && (
        <p role="status" className="text-sm text-ink-700">
          {message}
        </p>
      )}
    </div>
  );
}

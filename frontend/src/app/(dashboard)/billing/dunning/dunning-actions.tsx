"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { openBillingPortal, payDunningNow } from "@/app/actions/billing-status";
import { Button } from "@/components/ui/button";

export default function DunningActions() {
  const [pending, startTransition] = useTransition();
  const [message, setMessage] = useState<string | null>(null);
  const [success, setSuccess] = useState(false);
  const router = useRouter();

  const handlePortal = () => {
    setMessage(null);
    startTransition(async () => {
      const r = await openBillingPortal();
      if (r.url) {
        window.location.href = r.url;
      } else {
        setMessage(r.error ?? "Could not open billing portal");
      }
    });
  };

  const handlePayNow = () => {
    setMessage(null);
    setSuccess(false);
    startTransition(async () => {
      const r = await payDunningNow();
      if (r.paid) {
        setSuccess(true);
        setMessage("Payment recovered. Your account is active.");
        router.refresh();
      } else {
        setMessage(r.error ?? "Payment failed. Try updating your payment method.");
      }
    });
  };

  return (
    <div className="space-y-3">
      <div className="flex gap-3">
        <Button
          type="button"
          onClick={handlePortal}
          disabled={pending}
          variant="secondary"
        >
          {pending ? "Working..." : "Update Payment Method"}
        </Button>
        <Button
          type="button"
          onClick={handlePayNow}
          disabled={pending}
        >
          {pending ? "Charging..." : "Pay Now"}
        </Button>
      </div>
      {message && (
        <p className={`text-sm ${success ? "text-emerald-700" : "text-amber-700"}`}>
          {message}
        </p>
      )}
    </div>
  );
}

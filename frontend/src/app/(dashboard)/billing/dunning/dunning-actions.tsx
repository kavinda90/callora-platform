"use client";

import { useState, useTransition } from "react";
import { openBillingPortal } from "@/app/actions/billing-status";
import { Button } from "@/components/ui/button";

export default function DunningActions() {
  const [pending, startTransition] = useTransition();
  const [message, setMessage] = useState<string | null>(null);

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

  return (
    <div className="space-y-3">
      <div className="flex gap-3">
        <Button
          type="button"
          onClick={handlePortal}
          disabled={pending}
        >
          {pending ? "Working..." : "Pay or change the card"}
        </Button>
      </div>
      {message && (
        <p role="alert" className="text-sm text-amber-700">
          {message}
        </p>
      )}
    </div>
  );
}

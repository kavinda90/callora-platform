"use client";

import { Suspense } from "react";
import { useSearchParams } from "next/navigation";
import { CircleCheck } from "lucide-react";

/** Shown on the login page after an organisation is deleted (CAL-070). */
export default function DeletedNotice() {
  // useSearchParams needs a boundary to prerender the rest of the page
  return (
    <Suspense>
      <Notice />
    </Suspense>
  );
}

function Notice() {
  if (useSearchParams().get("reason") !== "organisation-deleted") return null;
  return (
    <div
      role="status"
      className="mb-6 flex gap-2.5 rounded-md border border-ink-200 bg-white px-3.5 py-3 text-[13px] text-ink-900"
    >
      <CircleCheck aria-hidden className="h-5 w-5 shrink-0 text-green-700" />
      <span>
        Your organisation has been deleted. Everyone in it has been signed out
        and can no longer sign in.
      </span>
    </div>
  );
}

"use client";

import { useSearchParams } from "next/navigation";

/** Folded on the blocked screen, but open when it has a failed download to report. */
export default function DataFold({ children }: { children: React.ReactNode }) {
  const failed = useSearchParams().get("export") === "failed";
  return (
    <details className="mt-6" open={failed || undefined}>
      <summary className="cursor-pointer text-sm font-medium text-ink-900 underline">
        Download or delete your data
      </summary>
      {children}
    </details>
  );
}

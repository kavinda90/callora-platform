"use client";

import { useState } from "react";
import { useRouter, unstable_rethrow } from "next/navigation";
import { format } from "date-fns";
import toast from "react-hot-toast";
import { undoAiOptOut, type AiOptOut } from "@/app/actions/blacklist";
import { Button } from "@/components/ui/button";

/** Do-not-call marks that the AI made during a call. */
export function AiOptOuts({ items, more, canUndo }: { items: AiOptOut[]; more: boolean; canUndo: boolean }) {
  const [asking, setAsking] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const router = useRouter();

  async function undo(item: AiOptOut) {
    setPending(true);
    try {
      const { explanation } = await undoAiOptOut(item.id);
      if (explanation) toast.error(explanation);
      else toast.success(`The mark on ${item.businessName} is removed.`);
      setAsking(null);
      router.refresh();
    } catch (err) {
      unstable_rethrow(err);
      toast.error("The mark could not be removed. Please try again.");
    } finally {
      setPending(false);
    }
  }

  return (
    <section className="rounded-xl border border-ink-200 bg-white p-6">
      <h2 className="text-sm font-semibold text-ink-900">Marked by your AI caller</h2>
      <p className="mt-1 text-sm text-ink-500">
        During a call, your AI understood that these people don&apos;t want to be called again. If it misunderstood, an admin can undo it.
      </p>
      <ul className="mt-4 divide-y divide-ink-100">
        {items.map((item) => (
          <li key={item.id} className="py-4">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div>
                <p className="text-sm font-medium text-ink-900">{item.businessName}</p>
                <p className="text-xs text-ink-500">
                  {item.phone}
                  {item.markedAt && ` · ${format(new Date(item.markedAt), "MMM d, yyyy")}`}
                </p>
              </div>
              {item.keptBecause ? (
                <p className="max-w-xs text-xs text-ink-500">{item.keptBecause}</p>
              ) : !canUndo ? (
                <p className="text-xs text-ink-500">Only an admin can undo it</p>
              ) : (
                asking !== item.id && (
                  <Button variant="outline" size="sm" onClick={() => setAsking(item.id)}>
                    Undo
                  </Button>
                )
              )}
            </div>
            {item.summary && <p className="mt-2 text-sm text-ink-700">Summary: {item.summary}</p>}
            {item.conversation && (
              <div className="mt-2 rounded-lg bg-ink-50 p-3">
                <p className="text-xs font-medium text-ink-500">
                  {item.shortened ? "The end of the conversation (the start isn't shown)" : "The conversation"}
                </p>
                <p className="mt-1 max-h-60 overflow-y-auto whitespace-pre-wrap text-sm text-ink-900">{item.conversation}</p>
              </div>
            )}
            {asking === item.id && !item.keptBecause && (
              <div className="mt-3 flex flex-wrap items-center gap-2">
                <p className="text-sm text-ink-900">
                  Undo only if they didn&apos;t ask you to stop calling, in any language. Calling them against their wish can be illegal.
                  Read the conversation to its end first. If their number is also in a running campaign or sequence, it can be called again.
                </p>
                <Button variant="destructive" size="sm" disabled={pending} onClick={() => undo(item)}>
                  They didn&apos;t ask. Undo
                </Button>
                <Button variant="outline" size="sm" disabled={pending} onClick={() => setAsking(null)}>
                  Cancel
                </Button>
              </div>
            )}
          </li>
        ))}
      </ul>
      {more && <p className="mt-2 text-xs text-ink-500">Only the newest {items.length} are shown.</p>}
    </section>
  );
}

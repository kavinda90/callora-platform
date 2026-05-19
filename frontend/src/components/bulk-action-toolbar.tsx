"use client";

import { useState, useTransition } from "react";
import { Button } from "@/components/ui/button";

export type BulkAction = {
 label: string;
 action: (ids: string[]) => Promise<void>;
 variant?: "default" | "danger";
};

/**
 * Sticky bottom-of-page toolbar that appears when ≥1 row is selected.
 *
 * Reuses the existing Tailwind palette — no new UI lib. Disables itself
 * during an in-flight action and surfaces inline errors via `setError`.
 */
export function BulkActionToolbar({
 selectedIds,
 actions,
 onClear,
}: {
 selectedIds: string[];
 actions: BulkAction[];
 onClear?: () => void;
}) {
 const [pending, startTransition] = useTransition();
 const [error, setError] = useState<string | null>(null);
 if (selectedIds.length === 0) return null;

 const run = (a: BulkAction) => {
 setError(null);
 startTransition(async () => {
 try {
 await a.action(selectedIds);
 onClear?.();
 } catch (e: any) {
 setError(e?.message || "Action failed");
 }
 });
 };

 return (
 <div className="fixed bottom-4 left-1/2 z-30 -translate-x-1/2 flex flex-col items-center gap-2">
 {error ? (
 <div className="rounded-md bg-red-50 px-3 py-1 text-xs text-red-700 ">
 {error}
 </div>
 ) : null}
 <div className="flex items-center gap-3 rounded-xl border border-ink-200 bg-white px-4 py-2 shadow-lg ">
 <span className="text-sm font-medium text-ink-700 ">
 {selectedIds.length} selected
 </span>
 <div className="h-4 w-px bg-ink-200 " />
 {actions.map((a) => (
 <Button
 key={a.label}
 type="button"
 variant={a.variant === "danger" ? "destructive" : "secondary"}
 size="sm"
 disabled={pending}
 onClick={() => run(a)}
 >
 {a.label}
 </Button>
 ))}
 {onClear ? (
 <Button
 type="button"
 variant="ghost"
 size="sm"
 onClick={onClear}
 >
 Clear
 </Button>
 ) : null}
 </div>
 </div>
 );
}

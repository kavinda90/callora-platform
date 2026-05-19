"use client";

import { useRouter, useSearchParams } from "next/navigation";
import { useState, useEffect } from "react";
import { Button } from "@/components/ui/button";

/**
 * Minimal date-range picker. Supports presets (7d / 30d / 90d) and a free-form
 * <input type="date"> pair. Updates `from`/`to` query params on the page; the
 * Server Component reads them on the next render and refetches via the
 * Server Action.
 */
export function DateRangePicker() {
 const router = useRouter();
 const params = useSearchParams();
 const [from, setFrom] = useState(params.get("from") ?? "");
 const [to, setTo] = useState(params.get("to") ?? "");

 useEffect(() => {
 setFrom(params.get("from") ?? "");
 setTo(params.get("to") ?? "");
 }, [params]);

 function applyPreset(days: number) {
 const now = new Date();
 const past = new Date(now.getTime() - days * 24 * 60 * 60 * 1000);
 const qs = new URLSearchParams(params.toString());
 qs.set("from", past.toISOString());
 qs.set("to", now.toISOString());
 router.push(`?${qs.toString()}`);
 }

 function applyCustom() {
 const qs = new URLSearchParams(params.toString());
 if (from) qs.set("from", new Date(from).toISOString());
 else qs.delete("from");
 if (to) qs.set("to", new Date(to).toISOString());
 else qs.delete("to");
 router.push(`?${qs.toString()}`);
 }

 function clear() {
 router.push("?");
 }

 return (
 <div className="flex flex-wrap items-end gap-2">
 <div className="flex gap-1">
 <Button onClick={() => applyPreset(7)} variant="secondary" size="sm">
 7d
 </Button>
 <Button onClick={() => applyPreset(30)} variant="secondary" size="sm">
 30d
 </Button>
 <Button onClick={() => applyPreset(90)} variant="secondary" size="sm">
 90d
 </Button>
 </div>
 <label className="text-xs text-ink-500 ">
 From
 <input
 type="date"
 value={from ? from.slice(0, 10) : ""}
 onChange={(e) => setFrom(e.target.value)}
 className="block bg-white border border-ink-200 rounded px-2 py-1 text-sm"
 />
 </label>
 <label className="text-xs text-ink-500 ">
 To
 <input
 type="date"
 value={to ? to.slice(0, 10) : ""}
 onChange={(e) => setTo(e.target.value)}
 className="block bg-white border border-ink-200 rounded px-2 py-1 text-sm"
 />
 </label>
 <Button onClick={applyCustom} size="sm">
 Apply
 </Button>
 <Button onClick={clear} variant="ghost" size="sm">
 Clear
 </Button>
 </div>
 );
}

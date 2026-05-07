"use client";
import { useState, useTransition } from "react";
import { searchTranscripts } from "@/app/actions/call-config";

interface Hit {
  callLogId: string;
  leadId: string | null;
  chunkIndex: number;
  content: string;
  outcome: string;
  distance: number;
  createdAt: string;
}

export default function TranscriptSearch() {
  const [pending, start] = useTransition();
  const [q, setQ] = useState("");
  const [outcome, setOutcome] = useState<"" | "WON" | "LOST" | "OPEN" | "UNKNOWN">("WON");
  const [hits, setHits] = useState<Hit[]>([]);
  const [error, setError] = useState<string | null>(null);

  function onSearch(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    if (!q.trim()) return;
    start(async () => {
      try {
        const r = await searchTranscripts(q.trim(), outcome || undefined, 10);
        setHits(r?.hits ?? []);
      } catch (err) {
        setError((err as Error).message);
      }
    });
  }

  return (
    <div className="space-y-3">
      <form onSubmit={onSearch} className="flex gap-2 items-end">
        <label className="text-sm flex-1">
          <span>Query</span>
          <input
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="how to handle 'we're already with a competitor' objection"
            className="mt-1 block w-full rounded border border-zinc-300 dark:border-zinc-700 bg-transparent px-2 py-1"
          />
        </label>
        <label className="text-sm">
          <span>Outcome filter</span>
          <select
            value={outcome}
            onChange={(e) => setOutcome(e.target.value as typeof outcome)}
            className="mt-1 block rounded border border-zinc-300 dark:border-zinc-700 bg-transparent px-2 py-1"
          >
            <option value="">Any</option>
            <option value="WON">WON</option>
            <option value="LOST">LOST</option>
            <option value="OPEN">OPEN</option>
            <option value="UNKNOWN">UNKNOWN</option>
          </select>
        </label>
        <button type="submit" disabled={pending} className="text-sm px-3 py-1.5 rounded bg-indigo-600 text-white hover:bg-indigo-700 disabled:opacity-50">
          {pending ? "Searching…" : "Search"}
        </button>
      </form>
      {error && <div className="text-xs text-red-500">{error}</div>}
      {!hits.length ? (
        <div className="text-xs text-zinc-500">{pending ? "Searching…" : "No results yet."}</div>
      ) : (
        <ul className="rounded-lg border border-zinc-200 dark:border-zinc-800 divide-y divide-zinc-200 dark:divide-zinc-800">
          {hits.map((h) => (
            <li key={`${h.callLogId}_${h.chunkIndex}`} className="px-3 py-2 text-sm">
              <div className="flex items-center justify-between text-xs text-zinc-500">
                <span>
                  <span className={`px-1.5 py-0.5 rounded ${h.outcome === "WON" ? "bg-emerald-100 text-emerald-700 dark:bg-emerald-500/10 dark:text-emerald-400" : h.outcome === "LOST" ? "bg-red-100 text-red-700" : "bg-zinc-200 text-zinc-700"}`}>{h.outcome}</span>
                  <span className="ml-2 font-mono">{h.callLogId.slice(0, 12)}…</span>
                </span>
                <span>distance {h.distance.toFixed(3)}</span>
              </div>
              <div className="mt-1 text-xs whitespace-pre-wrap text-zinc-700 dark:text-zinc-300">{h.content.slice(0, 600)}{h.content.length > 600 ? "…" : ""}</div>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

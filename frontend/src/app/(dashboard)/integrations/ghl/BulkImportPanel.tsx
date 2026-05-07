"use client";
import { useState, useTransition } from "react";
import { bulkImportGhlContacts } from "@/app/actions/ghl";

export default function BulkImportPanel() {
  const [pending, start] = useTransition();
  const [summary, setSummary] = useState<any>(null);
  const [error, setError] = useState<string | null>(null);
  const [cursor, setCursor] = useState<string | null>(null);

  function run(continueFromCursor: boolean) {
    setError(null);
    start(async () => {
      try {
        const r = await bulkImportGhlContacts({
          startCursor: continueFromCursor ? cursor : null,
          maxPages: 20,
        });
        setSummary(r);
        setCursor(r?.nextCursor ?? null);
      } catch (err) {
        setError((err as Error).message);
      }
    });
  }

  return (
    <div className="rounded-lg border border-zinc-200 dark:border-zinc-800 p-3 space-y-2">
      <div className="flex items-center gap-2">
        <button
          onClick={() => run(false)}
          disabled={pending}
          className="text-sm px-3 py-1.5 rounded bg-indigo-600 text-white hover:bg-indigo-700 disabled:opacity-50"
        >
          {pending ? "Importing…" : "Import contacts (first 2000)"}
        </button>
        {cursor && (
          <button
            onClick={() => run(true)}
            disabled={pending}
            className="text-sm px-3 py-1.5 rounded border border-zinc-300 dark:border-zinc-700 hover:bg-zinc-50 dark:hover:bg-zinc-800 disabled:opacity-50"
          >
            Continue (next 2000)
          </button>
        )}
        {error && <span className="text-xs text-red-500">{error}</span>}
      </div>
      {summary && (
        <div className="text-xs text-zinc-500 grid grid-cols-5 gap-2">
          <span>Pages: <strong className="text-zinc-700 dark:text-zinc-300">{summary.pages}</strong></span>
          <span>Fetched: <strong className="text-zinc-700 dark:text-zinc-300">{summary.fetched}</strong></span>
          <span>Upserted: <strong className="text-emerald-600">{summary.upserted}</strong></span>
          <span>Skipped: <strong className="text-amber-600">{summary.skipped}</strong></span>
          <span>Cursor: <span className="font-mono text-[10px]">{summary.nextCursor ?? "—done—"}</span></span>
        </div>
      )}
    </div>
  );
}

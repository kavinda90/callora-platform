"use client";
import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { startCalendarConnect, deleteCalendarConnection } from "@/app/actions/call-config";

interface Connection {
  id: string;
  provider: "GOOGLE" | "OUTLOOK";
  accountEmail: string;
  status: string;
  lastSyncedAt: string | null;
  errorMessage: string | null;
  createdAt: string;
}

export default function CalendarConnectionsTab({ initial }: { initial: Connection[] }) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [error, setError] = useState<string | null>(null);

  function connect(provider: "GOOGLE" | "OUTLOOK") {
    setError(null);
    start(async () => {
      try {
        const r = await startCalendarConnect(provider);
        if (r?.authorizeUrl) window.location.href = r.authorizeUrl;
        else setError("No authorize URL returned");
      } catch (err) {
        setError((err as Error).message);
      }
    });
  }

  return (
    <div className="space-y-3">
      {!initial.length ? (
        <div className="text-sm text-zinc-500">No calendars connected. The AI will book to its internal availability only.</div>
      ) : (
        <ul className="rounded-lg border border-zinc-200 dark:border-zinc-800 divide-y divide-zinc-200 dark:divide-zinc-800">
          {initial.map((c) => (
            <li key={c.id} className="px-3 py-2 text-sm flex items-center justify-between">
              <div>
                <span className="font-medium">{c.provider}</span>
                <span className="ml-2 font-mono text-xs">{c.accountEmail}</span>
                <span className={`ml-2 px-1.5 py-0.5 rounded text-xs ${c.status === "ACTIVE" ? "bg-emerald-100 text-emerald-700 dark:bg-emerald-500/10 dark:text-emerald-400" : "bg-red-100 text-red-700"}`}>{c.status}</span>
                {c.lastSyncedAt && <span className="ml-2 text-xs text-zinc-500">last synced {new Date(c.lastSyncedAt).toLocaleString()}</span>}
                {c.errorMessage && <div className="text-xs text-red-500">{c.errorMessage}</div>}
              </div>
              <button
                onClick={() => start(async () => { await deleteCalendarConnection(c.id); router.refresh(); })}
                disabled={pending}
                className="text-xs text-red-500 hover:underline"
              >
                Disconnect
              </button>
            </li>
          ))}
        </ul>
      )}
      <div className="flex gap-2">
        <button onClick={() => connect("GOOGLE")} disabled={pending} className="text-sm px-3 py-1.5 rounded bg-indigo-600 text-white hover:bg-indigo-700 disabled:opacity-50">
          Connect Google Calendar
        </button>
        <button onClick={() => connect("OUTLOOK")} disabled={pending} className="text-sm px-3 py-1.5 rounded bg-blue-700 text-white hover:bg-blue-800 disabled:opacity-50">
          Connect Outlook
        </button>
      </div>
      {error && <div className="text-xs text-red-500">{error}</div>}
    </div>
  );
}

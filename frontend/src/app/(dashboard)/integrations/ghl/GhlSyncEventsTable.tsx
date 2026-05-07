"use client";

interface SyncEvent {
  id: string;
  direction: string;
  eventType: string;
  externalId: string | null;
  internalId: string | null;
  status: string;
  errorMessage: string | null;
  createdAt: string;
  processedAt: string | null;
}

const STATUS_BADGE: Record<string, string> = {
  QUEUED: "bg-zinc-200 text-zinc-700",
  PROCESSED: "bg-emerald-100 text-emerald-700 dark:bg-emerald-500/10 dark:text-emerald-400",
  FAILED: "bg-red-100 text-red-700",
  SKIPPED: "bg-amber-100 text-amber-700",
};

export default function GhlSyncEventsTable({ initial }: { initial: SyncEvent[] }) {
  if (!initial.length) {
    return <div className="text-xs text-zinc-500">No sync events yet.</div>;
  }
  return (
    <div className="rounded-lg border border-zinc-200 dark:border-zinc-800 overflow-hidden">
      <table className="w-full text-xs">
        <thead className="bg-zinc-50 dark:bg-zinc-900 text-zinc-500">
          <tr>
            <th className="text-left px-3 py-2 font-medium">When</th>
            <th className="text-left px-3 py-2 font-medium">Dir</th>
            <th className="text-left px-3 py-2 font-medium">Event</th>
            <th className="text-left px-3 py-2 font-medium">External</th>
            <th className="text-left px-3 py-2 font-medium">Internal</th>
            <th className="text-left px-3 py-2 font-medium">Status</th>
            <th className="text-left px-3 py-2 font-medium">Error</th>
          </tr>
        </thead>
        <tbody>
          {initial.map((e) => (
            <tr key={e.id} className="border-t border-zinc-200 dark:border-zinc-800">
              <td className="px-3 py-2">{new Date(e.createdAt).toLocaleString()}</td>
              <td className="px-3 py-2">{e.direction}</td>
              <td className="px-3 py-2 font-mono">{e.eventType}</td>
              <td className="px-3 py-2 font-mono">{e.externalId?.slice(0, 16) ?? "—"}</td>
              <td className="px-3 py-2 font-mono">{e.internalId?.slice(0, 16) ?? "—"}</td>
              <td className="px-3 py-2"><span className={`px-1.5 py-0.5 rounded ${STATUS_BADGE[e.status] ?? ""}`}>{e.status}</span></td>
              <td className="px-3 py-2 text-red-500">{e.errorMessage?.slice(0, 60) ?? ""}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

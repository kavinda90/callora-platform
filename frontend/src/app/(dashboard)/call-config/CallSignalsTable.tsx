"use client";

interface Signal {
  id: string;
  callLogId: string;
  kind: string;
  label: string | null;
  snippet: string | null;
  sentimentScore: number | null;
  action: string | null;
  occurredAt: string;
}

const KIND_BADGE: Record<string, string> = {
  HARD_STOP: "bg-red-100 text-red-700",
  OBJECTION: "bg-amber-100 text-amber-700",
  SENTIMENT_SPIKE: "bg-orange-100 text-orange-700",
  TALK_RATIO_ALERT: "bg-blue-100 text-blue-700",
  COMPETITOR_MENTION: "bg-violet-100 text-violet-700",
};

export default function CallSignalsTable({ initial }: { initial: Signal[] }) {
  if (!initial.length) {
    return <div className="text-xs text-zinc-500">No signals captured yet.</div>;
  }
  return (
    <div className="rounded-lg border border-zinc-200 dark:border-zinc-800 overflow-hidden">
      <table className="w-full text-xs">
        <thead className="bg-zinc-50 dark:bg-zinc-900 text-zinc-500">
          <tr>
            <th className="text-left px-3 py-2 font-medium">When</th>
            <th className="text-left px-3 py-2 font-medium">Kind</th>
            <th className="text-left px-3 py-2 font-medium">Label</th>
            <th className="text-left px-3 py-2 font-medium">Snippet</th>
            <th className="text-left px-3 py-2 font-medium">Action</th>
          </tr>
        </thead>
        <tbody>
          {initial.slice(0, 50).map((s) => (
            <tr key={s.id} className="border-t border-zinc-200 dark:border-zinc-800">
              <td className="px-3 py-2">{new Date(s.occurredAt).toLocaleString()}</td>
              <td className="px-3 py-2">
                <span className={`px-1.5 py-0.5 rounded ${KIND_BADGE[s.kind] ?? ""}`}>{s.kind}</span>
              </td>
              <td className="px-3 py-2 font-mono">{s.label ?? "—"}</td>
              <td className="px-3 py-2 italic text-zinc-500">{s.snippet?.slice(0, 100) ?? "—"}</td>
              <td className="px-3 py-2 font-mono">{s.action ?? "—"}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

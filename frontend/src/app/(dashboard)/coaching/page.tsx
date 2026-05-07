import Link from "next/link";
import { listCoachingDigests } from "@/app/actions/coaching";
import GenerateButton from "./GenerateButton";

export const dynamic = "force-dynamic";

const STATUS_BADGE: Record<string, string> = {
  PENDING: "bg-zinc-200 text-zinc-700",
  READY: "bg-indigo-100 text-indigo-700",
  EMAILED: "bg-emerald-100 text-emerald-700 dark:bg-emerald-500/10 dark:text-emerald-400",
  FAILED: "bg-red-100 text-red-700",
  SKIPPED: "bg-amber-100 text-amber-700",
};

function pct(x: number | null | undefined): string {
  if (x === null || x === undefined) return "—";
  return `${(x * 100).toFixed(1)}%`;
}

export default async function CoachingPage() {
  let items: any[] = [];
  let error: string | null = null;
  try {
    const r = await listCoachingDigests();
    items = r.items ?? [];
  } catch (err) {
    error = (err as Error).message;
  }

  return (
    <div className="space-y-6">
      <div className="flex items-end justify-between">
        <div>
          <h1 className="text-2xl font-semibold">Auto-coaching</h1>
          <p className="text-sm text-zinc-500 dark:text-zinc-400 mt-1">
            Weekly Gemini-generated coaching from your call transcripts. Compares each rep against the org&apos;s top quartile.
          </p>
        </div>
        <GenerateButton />
      </div>

      {error && <div className="rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-700">{error}</div>}

      {!items.length ? (
        <div className="rounded-lg border border-zinc-200 dark:border-zinc-800 p-6 text-sm text-zinc-500">
          No digests yet. Wait for next Monday or click &quot;Generate now&quot; to preview.
        </div>
      ) : (
        <div className="rounded-lg border border-zinc-200 dark:border-zinc-800 overflow-hidden">
          <table className="w-full text-sm">
            <thead className="bg-zinc-50 dark:bg-zinc-900 text-zinc-500">
              <tr>
                <th className="text-left px-3 py-2 font-medium">Week</th>
                <th className="text-left px-3 py-2 font-medium">Scope</th>
                <th className="text-left px-3 py-2 font-medium">Status</th>
                <th className="text-right px-3 py-2 font-medium">Calls</th>
                <th className="text-right px-3 py-2 font-medium">Qualified</th>
                <th className="text-right px-3 py-2 font-medium">Rate</th>
                <th className="text-right px-3 py-2 font-medium">Org top-25%</th>
                <th className="text-left px-3 py-2 font-medium">Headline</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {items.map((d: any) => (
                <tr key={d.id} className="border-t border-zinc-200 dark:border-zinc-800">
                  <td className="px-3 py-2 text-xs">{new Date(d.weekStartUtc).toISOString().slice(0, 10)}</td>
                  <td className="px-3 py-2 text-xs">{d.userId ? "Per-rep" : "Org-wide"}</td>
                  <td className="px-3 py-2"><span className={`px-1.5 py-0.5 rounded text-xs ${STATUS_BADGE[d.status] ?? ""}`}>{d.status}</span></td>
                  <td className="px-3 py-2 text-right">{d.callsTotal}</td>
                  <td className="px-3 py-2 text-right">{d.callsQualified}</td>
                  <td className="px-3 py-2 text-right">{pct(d.callsTotal ? d.callsQualified / d.callsTotal : null)}</td>
                  <td className="px-3 py-2 text-right">{pct(d.topQuartileRate)}</td>
                  <td className="px-3 py-2 text-xs text-zinc-700 dark:text-zinc-300">{d.headline ?? "—"}</td>
                  <td className="px-3 py-2 text-right text-xs">
                    {d.status === "READY" || d.status === "EMAILED" ? (
                      <Link href={`/coaching/${d.id}`} className="text-indigo-600 hover:underline">Open</Link>
                    ) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

import Link from "next/link";
import { getCoachingDigest } from "@/app/actions/coaching";

export const dynamic = "force-dynamic";

const KIND_STYLE: Record<string, { color: string; label: string }> = {
  STRENGTH:    { color: "border-emerald-500", label: "Strength" },
  WEAKNESS:    { color: "border-amber-500",   label: "Weakness" },
  ACTION_ITEM: { color: "border-red-500",     label: "Action item" },
  COMPARISON:  { color: "border-blue-500",    label: "Comparison" },
};

function pct(x: number | null | undefined): string {
  if (x === null || x === undefined) return "—";
  return `${(x * 100).toFixed(1)}%`;
}

export default async function CoachingDigestDetail({ params }: { params: { id: string } }) {
  let digest: any = null;
  let error: string | null = null;
  try {
    const r = await getCoachingDigest(params.id);
    digest = r.digest;
  } catch (err) {
    error = (err as Error).message;
  }
  if (error) {
    return <div className="rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-700">{error}</div>;
  }
  if (!digest) return <div className="text-sm text-zinc-500">Not found.</div>;

  const repRate = digest.callsTotal ? digest.callsQualified / digest.callsTotal : 0;

  return (
    <div className="space-y-6 max-w-3xl">
      <div>
        <Link href="/coaching" className="text-xs text-indigo-600 hover:underline">← All digests</Link>
        <h1 className="text-2xl font-semibold mt-2">
          Week of {new Date(digest.weekStartUtc).toISOString().slice(0, 10)}
          {digest.userId ? "" : " · Org-wide"}
        </h1>
        {digest.headline && <p className="text-sm text-zinc-600 dark:text-zinc-400 mt-1">{digest.headline}</p>}
      </div>

      <div className="grid grid-cols-4 gap-3">
        {[
          { label: "Calls", value: digest.callsTotal },
          { label: "Connected", value: digest.callsConnected },
          { label: "Qualified", value: digest.callsQualified },
          { label: "Booked", value: digest.callsBooked },
        ].map((s) => (
          <div key={s.label} className="rounded-lg border border-zinc-200 dark:border-zinc-800 p-3 text-center">
            <div className="text-2xl font-semibold">{s.value}</div>
            <div className="text-xs text-zinc-500 uppercase tracking-wide mt-1">{s.label}</div>
          </div>
        ))}
      </div>

      <div className="text-sm text-zinc-600 dark:text-zinc-400">
        Your qualified-rate <strong className="text-zinc-900 dark:text-zinc-100">{pct(repRate)}</strong> · Org average <strong>{pct(digest.orgQualifiedRate)}</strong> · Top quartile <strong>{pct(digest.topQuartileRate)}</strong>
      </div>

      {digest.summary && (
        <div className="rounded-lg border border-zinc-200 dark:border-zinc-800 p-4 text-sm leading-relaxed">
          {digest.summary}
        </div>
      )}

      <div className="space-y-3">
        {digest.insights.map((ins: any) => {
          const s = KIND_STYLE[ins.kind] ?? KIND_STYLE.ACTION_ITEM;
          return (
            <div key={ins.id} className={`rounded-lg border-l-4 ${s.color} bg-zinc-50 dark:bg-zinc-900 p-3`}>
              <div className="text-[11px] font-semibold uppercase tracking-wide text-zinc-500">{s.label}</div>
              <div className="text-base font-semibold mt-0.5">{ins.title}</div>
              <p className="text-sm mt-1 text-zinc-700 dark:text-zinc-300 leading-relaxed">{ins.body}</p>
              {Array.isArray(ins.evidenceJson) && ins.evidenceJson.length > 0 && (
                <ul className="mt-2 space-y-1 text-xs">
                  {ins.evidenceJson.slice(0, 3).map((e: any, i: number) => (
                    <li key={i} className="font-mono text-zinc-500 italic">&ldquo;{e.snippet?.slice(0, 200)}&rdquo;</li>
                  ))}
                </ul>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

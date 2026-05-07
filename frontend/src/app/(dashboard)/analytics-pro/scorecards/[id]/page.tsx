import Link from "next/link";
import { getScorecard } from "@/app/actions/analytics-pro";

export const dynamic = "force-dynamic";

export default async function ScorecardDetail({ params }: { params: { id: string } }) {
  let r: any = null;
  let error: string | null = null;
  try {
    r = await getScorecard(params.id);
  } catch (err) {
    error = (err as Error).message;
  }
  if (error) return <div className="text-sm text-red-500">{error}</div>;
  if (!r?.scorecard) return <div className="text-sm text-zinc-500">Not found.</div>;

  const sc = r.scorecard;
  const c = r.call;
  const dims = [
    { k: "pacingScore", l: "Pacing" },
    { k: "interruptionScore", l: "Interruptions" },
    { k: "objectionScore", l: "Objection handling" },
    { k: "confirmationScore", l: "Confirmation" },
    { k: "followThroughScore", l: "Follow-through" },
  ];

  return (
    <div className="space-y-6 max-w-3xl">
      <div>
        <Link href="/analytics-pro" className="text-xs text-indigo-600 hover:underline">← Analytics Pro</Link>
        <h1 className="text-2xl font-semibold mt-2">Call scorecard · {sc.score}/100</h1>
        <p className="text-xs text-zinc-500 mt-1">{c?.lead?.businessName ?? "—"} · {c?.status} · {Math.round((c?.duration ?? 0) / 60)}m · {new Date(sc.scoredAt).toLocaleString()}</p>
      </div>
      {sc.critique && (
        <div className="rounded-lg border border-zinc-200 dark:border-zinc-800 p-4 text-sm leading-relaxed">{sc.critique}</div>
      )}
      <div className="grid grid-cols-5 gap-3">
        {dims.map((d) => (
          <div key={d.k} className="rounded-lg border border-zinc-200 dark:border-zinc-800 p-3 text-center">
            <div className="text-2xl font-semibold">{sc[d.k]}</div>
            <div className="text-xs text-zinc-500 uppercase tracking-wide mt-1">{d.l}</div>
          </div>
        ))}
      </div>
      {c?.summary && (
        <section>
          <h2 className="text-sm font-semibold mb-1">Call summary</h2>
          <p className="text-sm text-zinc-700 dark:text-zinc-300">{c.summary}</p>
        </section>
      )}
      {c?.transcript && (
        <section>
          <h2 className="text-sm font-semibold mb-1">Transcript</h2>
          <pre className="text-xs whitespace-pre-wrap text-zinc-600 dark:text-zinc-400 p-3 rounded border border-zinc-200 dark:border-zinc-800 max-h-96 overflow-auto">{c.transcript}</pre>
        </section>
      )}
    </div>
  );
}

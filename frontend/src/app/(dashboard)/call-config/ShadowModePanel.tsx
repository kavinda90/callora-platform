"use client";
import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { startShadowRun, getShadowRun } from "@/app/actions/call-config";

interface Variant { id: string; name: string; status: string; industry: string | null; persona: string | null }
interface ShadowRun {
  id: string;
  variantId: string;
  daysBack: number;
  sampleSize: number;
  status: string;
  totalRuns: number;
  estBooked: number;
  estQualified: number;
  estRejected: number;
  estNoChange: number;
  errorMessage: string | null;
  createdAt: string;
  completedAt: string | null;
}

export default function ShadowModePanel({ variants, runs }: { variants: Variant[]; runs: ShadowRun[] }) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [variantId, setVariantId] = useState("");
  const [days, setDays] = useState(7);
  const [size, setSize] = useState(10);
  const [error, setError] = useState<string | null>(null);
  const [polling, setPolling] = useState<string | null>(null);
  const [latest, setLatest] = useState<ShadowRun | null>(null);

  function run() {
    setError(null);
    if (!variantId) { setError("Pick a variant"); return; }
    start(async () => {
      try {
        const r = await startShadowRun({ variantId, daysBack: days, sampleSize: size });
        setPolling(r.id);
        // Poll once after 5s and again after 15s.
        setTimeout(async () => {
          const x = await getShadowRun(r.id);
          setLatest(x.run);
        }, 5000);
        setTimeout(async () => {
          const x = await getShadowRun(r.id);
          setLatest(x.run);
          router.refresh();
        }, 15000);
      } catch (err) {
        setError((err as Error).message);
      }
    });
  }

  return (
    <div className="space-y-3">
      <div className="rounded-lg border border-zinc-200 dark:border-zinc-800 p-3 grid grid-cols-4 gap-2 items-end">
        <label className="text-sm col-span-2">
          <span>Candidate variant</span>
          <select value={variantId} onChange={(e) => setVariantId(e.target.value)} disabled={pending} className="mt-1 block w-full rounded border border-zinc-300 dark:border-zinc-700 bg-transparent px-2 py-1">
            <option value="">— pick a variant —</option>
            {variants.map((v) => (
              <option key={v.id} value={v.id}>{v.name} ({v.status} · {v.industry ?? "default"})</option>
            ))}
          </select>
        </label>
        <label className="text-sm"><span>Days back</span><input type="number" min={1} max={60} value={days} onChange={(e) => setDays(Number(e.target.value))} className="mt-1 block w-full rounded border border-zinc-300 dark:border-zinc-700 bg-transparent px-2 py-1" /></label>
        <label className="text-sm"><span>Sample size</span><input type="number" min={1} max={100} value={size} onChange={(e) => setSize(Number(e.target.value))} className="mt-1 block w-full rounded border border-zinc-300 dark:border-zinc-700 bg-transparent px-2 py-1" /></label>
        <button onClick={run} disabled={pending} className="col-span-4 text-sm px-3 py-1.5 rounded bg-indigo-600 text-white hover:bg-indigo-700 disabled:opacity-50 mt-2">
          {pending ? "Starting…" : "Run shadow eval"}
        </button>
        {error && <div className="col-span-4 text-xs text-red-500">{error}</div>}
        {polling && <div className="col-span-4 text-xs text-zinc-500">Run {polling.slice(0, 12)}… polling every 10s.</div>}
        {latest && (
          <div className="col-span-4 text-xs text-zinc-500">
            Status: <strong>{latest.status}</strong> · runs {latest.totalRuns} · booked {latest.estBooked} · qual {latest.estQualified} · rejected {latest.estRejected} · nochange {latest.estNoChange}
          </div>
        )}
      </div>

      {!runs.length ? (
        <div className="text-xs text-zinc-500">No shadow runs yet.</div>
      ) : (
        <div className="rounded-lg border border-zinc-200 dark:border-zinc-800 overflow-hidden">
          <table className="w-full text-xs">
            <thead className="bg-zinc-50 dark:bg-zinc-900 text-zinc-500">
              <tr>
                <th className="text-left px-3 py-2 font-medium">When</th>
                <th className="text-left px-3 py-2 font-medium">Variant</th>
                <th className="text-left px-3 py-2 font-medium">Status</th>
                <th className="text-right px-3 py-2 font-medium">Runs</th>
                <th className="text-right px-3 py-2 font-medium">Booked</th>
                <th className="text-right px-3 py-2 font-medium">Qual</th>
                <th className="text-right px-3 py-2 font-medium">Rej</th>
                <th className="text-right px-3 py-2 font-medium">No Δ</th>
              </tr>
            </thead>
            <tbody>
              {runs.slice(0, 20).map((r) => (
                <tr key={r.id} className="border-t border-zinc-200 dark:border-zinc-800">
                  <td className="px-3 py-2">{new Date(r.createdAt).toLocaleString()}</td>
                  <td className="px-3 py-2 font-mono">{r.variantId.slice(0, 10)}…</td>
                  <td className="px-3 py-2">{r.status}</td>
                  <td className="px-3 py-2 text-right">{r.totalRuns}</td>
                  <td className="px-3 py-2 text-right text-emerald-600 font-semibold">{r.estBooked}</td>
                  <td className="px-3 py-2 text-right">{r.estQualified}</td>
                  <td className="px-3 py-2 text-right text-red-500">{r.estRejected}</td>
                  <td className="px-3 py-2 text-right text-zinc-500">{r.estNoChange}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

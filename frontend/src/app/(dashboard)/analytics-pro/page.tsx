import Link from "next/link";
import {
  listCostDaily,
  listCostRollup,
  listScorecards,
  listCohortFunnel,
} from "@/app/actions/analytics-pro";

export const dynamic = "force-dynamic";

function fmtUsd(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`;
}
function pct(num: number, den: number): string {
  return den ? `${((num / den) * 100).toFixed(1)}%` : "—";
}

export default async function AnalyticsProPage() {
  let daily: any[] = [];
  let rollup: any[] = [];
  let flagged: any[] = [];
  let funnel: any[] = [];
  let error: string | null = null;
  try {
    const [d, r, f, fn] = await Promise.all([
      listCostDaily(),
      listCostRollup(),
      listScorecards(true),
      listCohortFunnel(),
    ]);
    daily = d.items ?? [];
    rollup = r.items ?? [];
    flagged = f.items ?? [];
    funnel = fn.items ?? [];
  } catch (err) {
    error = (err as Error).message;
  }

  const dailyTotalsCents = daily.reduce((s, d) => s + d.vapiCents, 0);
  const dailyTotalCalls = daily.reduce((s, d) => s + d.calls, 0);
  const dailyTotalQual = daily.reduce((s, d) => s + d.qualified, 0);
  const cpq = dailyTotalQual > 0 ? dailyTotalsCents / dailyTotalQual : 0;

  return (
    <div className="space-y-8">
      <div>
        <h1 className="text-2xl font-semibold">Analytics Pro</h1>
        <p className="text-sm text-zinc-500 dark:text-zinc-400 mt-1">
          Cost-per-qualified, cohort funnel, and the AI-flagged bottom-5% calls for human review.
        </p>
      </div>

      {error && <div className="text-sm text-red-500">{error}</div>}

      <section>
        <h2 className="text-sm font-semibold mb-2">Last 30 days</h2>
        <div className="grid grid-cols-4 gap-3">
          <div className="rounded-lg border border-zinc-200 dark:border-zinc-800 p-3 text-center">
            <div className="text-2xl font-semibold">{dailyTotalCalls}</div>
            <div className="text-xs text-zinc-500 uppercase tracking-wide mt-1">Calls</div>
          </div>
          <div className="rounded-lg border border-zinc-200 dark:border-zinc-800 p-3 text-center">
            <div className="text-2xl font-semibold">{fmtUsd(dailyTotalsCents)}</div>
            <div className="text-xs text-zinc-500 uppercase tracking-wide mt-1">Vapi spend</div>
          </div>
          <div className="rounded-lg border border-zinc-200 dark:border-zinc-800 p-3 text-center">
            <div className="text-2xl font-semibold">{dailyTotalQual}</div>
            <div className="text-xs text-zinc-500 uppercase tracking-wide mt-1">Qualified</div>
          </div>
          <div className="rounded-lg border border-zinc-200 dark:border-zinc-800 p-3 text-center">
            <div className="text-2xl font-semibold">{cpq ? fmtUsd(cpq) : "—"}</div>
            <div className="text-xs text-zinc-500 uppercase tracking-wide mt-1">Cost per qualified</div>
          </div>
        </div>
      </section>

      <section>
        <h2 className="text-sm font-semibold mb-2">Cost rollup (per campaign × variant × area-code)</h2>
        {!rollup.length ? (
          <div className="text-xs text-zinc-500">No rollup rows yet (worker runs daily at 02:00 UTC).</div>
        ) : (
          <div className="rounded-lg border border-zinc-200 dark:border-zinc-800 overflow-hidden">
            <table className="w-full text-xs">
              <thead className="bg-zinc-50 dark:bg-zinc-900 text-zinc-500">
                <tr>
                  <th className="text-left px-3 py-2 font-medium">Day</th>
                  <th className="text-left px-3 py-2 font-medium">Campaign</th>
                  <th className="text-left px-3 py-2 font-medium">Variant</th>
                  <th className="text-left px-3 py-2 font-medium">Area</th>
                  <th className="text-right px-3 py-2 font-medium">Calls</th>
                  <th className="text-right px-3 py-2 font-medium">Qual</th>
                  <th className="text-right px-3 py-2 font-medium">Vapi</th>
                  <th className="text-right px-3 py-2 font-medium">$/qual</th>
                </tr>
              </thead>
              <tbody>
                {rollup.slice(0, 50).map((r: any) => (
                  <tr key={r.id} className="border-t border-zinc-200 dark:border-zinc-800">
                    <td className="px-3 py-2">{new Date(r.dayUtc).toISOString().slice(0, 10)}</td>
                    <td className="px-3 py-2 font-mono">{r.campaignId?.slice(0, 8) ?? "—"}</td>
                    <td className="px-3 py-2 font-mono">{r.promptVariantId?.slice(0, 8) ?? "—"}</td>
                    <td className="px-3 py-2 font-mono">{r.areaCode ?? "—"}</td>
                    <td className="px-3 py-2 text-right">{r.callsTotal}</td>
                    <td className="px-3 py-2 text-right">{r.callsQualified}</td>
                    <td className="px-3 py-2 text-right">{fmtUsd(r.vapiCostCents)}</td>
                    <td className="px-3 py-2 text-right">{r.callsQualified ? fmtUsd(r.vapiCostCents / r.callsQualified) : "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section>
        <h2 className="text-sm font-semibold mb-2">Flagged for review (bottom 5% scorecards)</h2>
        {!flagged.length ? (
          <div className="text-xs text-zinc-500">No flagged calls yet.</div>
        ) : (
          <ul className="rounded-lg border border-zinc-200 dark:border-zinc-800 divide-y divide-zinc-200 dark:divide-zinc-800">
            {flagged.slice(0, 30).map((s: any) => (
              <li key={s.id} className="px-3 py-2 text-sm flex items-center justify-between">
                <div>
                  <span className="font-mono text-xs">{s.callLogId.slice(0, 14)}…</span>
                  <span className="ml-2 text-xs text-zinc-500">{new Date(s.scoredAt).toLocaleDateString()}</span>
                </div>
                <div className="text-xs text-zinc-500 flex gap-3 items-center">
                  <span>pacing {s.pacingScore}</span>
                  <span>obj {s.objectionScore}</span>
                  <span>fol {s.followThroughScore}</span>
                  <span className="px-1.5 py-0.5 rounded bg-red-100 text-red-700 font-semibold">{s.score}</span>
                  <Link href={`/analytics-pro/scorecards/${s.id}`} className="text-indigo-600 hover:underline">Open</Link>
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section>
        <h2 className="text-sm font-semibold mb-2">Cohort funnel (last week)</h2>
        {!funnel.length ? (
          <div className="text-xs text-zinc-500">No funnel snapshot yet (runs Mondays 14:00 UTC).</div>
        ) : (
          <div className="rounded-lg border border-zinc-200 dark:border-zinc-800 overflow-hidden">
            <table className="w-full text-xs">
              <thead className="bg-zinc-50 dark:bg-zinc-900 text-zinc-500">
                <tr>
                  <th className="text-left px-3 py-2 font-medium">Industry</th>
                  <th className="text-left px-3 py-2 font-medium">Area</th>
                  <th className="text-right px-3 py-2 font-medium">Hour</th>
                  <th className="text-right px-3 py-2 font-medium">Dialed</th>
                  <th className="text-right px-3 py-2 font-medium">Conn</th>
                  <th className="text-right px-3 py-2 font-medium">Qual</th>
                  <th className="text-right px-3 py-2 font-medium">Booked</th>
                  <th className="text-right px-3 py-2 font-medium">Won</th>
                  <th className="text-right px-3 py-2 font-medium">Conv%</th>
                </tr>
              </thead>
              <tbody>
                {funnel.slice(0, 50).map((f: any) => (
                  <tr key={f.id} className="border-t border-zinc-200 dark:border-zinc-800">
                    <td className="px-3 py-2">{f.industry ?? "—"}</td>
                    <td className="px-3 py-2 font-mono">{f.areaCode ?? "—"}</td>
                    <td className="px-3 py-2 text-right">{f.hourBucket ?? "—"}</td>
                    <td className="px-3 py-2 text-right">{f.dialed}</td>
                    <td className="px-3 py-2 text-right">{f.connected}</td>
                    <td className="px-3 py-2 text-right">{f.qualified}</td>
                    <td className="px-3 py-2 text-right">{f.booked}</td>
                    <td className="px-3 py-2 text-right">{f.won}</td>
                    <td className="px-3 py-2 text-right font-semibold">{pct(f.qualified, f.dialed)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}

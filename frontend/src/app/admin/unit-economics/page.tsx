import Link from "next/link";
import { platformFetch } from "@/lib/platformApi";

export const dynamic = "force-dynamic";

function fmtUsd(c: number): string { return `$${(c / 100).toFixed(2)}`; }
function pct(num: number, den: number): string { return den ? `${((num / den) * 100).toFixed(1)}%` : "—"; }

export default async function UnitEconomicsPage() {
  let totals: any[] = [];
  let recent: any[] = [];
  let error: string | null = null;
  try {
    const [t, r] = await Promise.all([
      platformFetch("/unit-economics/totals?days=30"),
      platformFetch("/unit-economics?days=14"),
    ]);
    totals = t.items ?? [];
    recent = r.items ?? [];
  } catch (err) {
    error = (err as Error).message;
  }

  const orgRev = totals.reduce((s, x) => s + x.revenueCents, 0);
  const orgCost = totals.reduce((s, x) => s + x.costCents, 0);
  const margin = orgRev - orgCost;
  const marginPct = orgRev ? (margin / orgRev) * 100 : 0;

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold">Unit Economics</h1>
        <p className="text-sm text-zinc-500 mt-1">Revenue minus cost per tenant. Bottom of the table = orgs you're losing money on.</p>
      </div>

      {error && <div className="text-sm text-red-500">{error}</div>}

      <div className="grid grid-cols-4 gap-3">
        <div className="rounded-lg border border-zinc-200 p-3 text-center">
          <div className="text-2xl font-semibold">{fmtUsd(orgRev)}</div>
          <div className="text-xs text-zinc-500 uppercase mt-1">30d revenue</div>
        </div>
        <div className="rounded-lg border border-zinc-200 p-3 text-center">
          <div className="text-2xl font-semibold">{fmtUsd(orgCost)}</div>
          <div className="text-xs text-zinc-500 uppercase mt-1">30d cost</div>
        </div>
        <div className="rounded-lg border border-zinc-200 p-3 text-center">
          <div className={`text-2xl font-semibold ${margin < 0 ? "text-red-600" : "text-emerald-600"}`}>{fmtUsd(margin)}</div>
          <div className="text-xs text-zinc-500 uppercase mt-1">Gross margin</div>
        </div>
        <div className="rounded-lg border border-zinc-200 p-3 text-center">
          <div className={`text-2xl font-semibold ${marginPct < 0 ? "text-red-600" : "text-emerald-600"}`}>{marginPct.toFixed(1)}%</div>
          <div className="text-xs text-zinc-500 uppercase mt-1">Margin %</div>
        </div>
      </div>

      <section>
        <h2 className="text-sm font-semibold mb-2">Worst-margin tenants (last 30d)</h2>
        <div className="rounded-lg border border-zinc-200 overflow-hidden">
          <table className="w-full text-xs">
            <thead className="bg-zinc-50 text-zinc-500">
              <tr>
                <th className="text-left px-3 py-2 font-medium">Org</th>
                <th className="text-left px-3 py-2 font-medium">Status</th>
                <th className="text-right px-3 py-2 font-medium">Calls</th>
                <th className="text-right px-3 py-2 font-medium">Qual</th>
                <th className="text-right px-3 py-2 font-medium">Rev</th>
                <th className="text-right px-3 py-2 font-medium">Cost</th>
                <th className="text-right px-3 py-2 font-medium">Margin</th>
                <th className="text-right px-3 py-2 font-medium">Margin %</th>
              </tr>
            </thead>
            <tbody>
              {totals.slice(0, 30).map((r: any) => (
                <tr key={r.organizationId} className="border-t border-zinc-200">
                  <td className="px-3 py-2"><Link href={`/admin/tenants/${r.organizationId}`} className="text-indigo-600 hover:underline">{r.orgName}</Link></td>
                  <td className="px-3 py-2">{r.orgStatus}</td>
                  <td className="px-3 py-2 text-right">{r.callsTotal}</td>
                  <td className="px-3 py-2 text-right">{r.qualifiedTotal}</td>
                  <td className="px-3 py-2 text-right">{fmtUsd(r.revenueCents)}</td>
                  <td className="px-3 py-2 text-right">{fmtUsd(r.costCents)}</td>
                  <td className={`px-3 py-2 text-right font-semibold ${r.grossMarginCents < 0 ? "text-red-600" : "text-emerald-600"}`}>{fmtUsd(r.grossMarginCents)}</td>
                  <td className="px-3 py-2 text-right">{pct(r.grossMarginCents, r.revenueCents)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <section>
        <h2 className="text-sm font-semibold mb-2">Recent daily snapshots</h2>
        <div className="rounded-lg border border-zinc-200 overflow-hidden">
          <table className="w-full text-xs">
            <thead className="bg-zinc-50 text-zinc-500">
              <tr>
                <th className="text-left px-3 py-2 font-medium">Day</th>
                <th className="text-left px-3 py-2 font-medium">Org</th>
                <th className="text-right px-3 py-2 font-medium">Calls</th>
                <th className="text-right px-3 py-2 font-medium">Vapi</th>
                <th className="text-right px-3 py-2 font-medium">Gemini</th>
                <th className="text-right px-3 py-2 font-medium">Number</th>
                <th className="text-right px-3 py-2 font-medium">Email</th>
                <th className="text-right px-3 py-2 font-medium">Revenue</th>
                <th className="text-right px-3 py-2 font-medium">Margin</th>
              </tr>
            </thead>
            <tbody>
              {recent.slice(0, 50).map((r: any) => (
                <tr key={r.id} className="border-t border-zinc-200">
                  <td className="px-3 py-2">{new Date(r.dayUtc).toISOString().slice(0, 10)}</td>
                  <td className="px-3 py-2 font-mono">{r.organizationId.slice(0, 10)}…</td>
                  <td className="px-3 py-2 text-right">{r.callsTotal}</td>
                  <td className="px-3 py-2 text-right">{fmtUsd(r.vapiCostCents)}</td>
                  <td className="px-3 py-2 text-right">{fmtUsd(r.geminiCostCents)}</td>
                  <td className="px-3 py-2 text-right">{fmtUsd(r.numberRentalCents)}</td>
                  <td className="px-3 py-2 text-right">{fmtUsd(r.emailCostCents)}</td>
                  <td className="px-3 py-2 text-right">{fmtUsd(r.revenueCents)}</td>
                  <td className={`px-3 py-2 text-right font-semibold ${r.grossMarginCents < 0 ? "text-red-600" : "text-emerald-600"}`}>{fmtUsd(r.grossMarginCents)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}

/**
 * Wave O1 — public status page.
 *
 * Hits the gateway's /api/status aggregator (cached 5s). No auth.
 * Renders a simple per-service grid + overall badge, refreshed via
 * a Next.js revalidation tick rather than client polling so the page
 * stays static-friendly.
 */

const GATEWAY_URL =
  process.env.NEXT_PUBLIC_API_URL || "http://localhost:4000";

export const revalidate = 10; // ISR: refresh every 10s

interface Service {
  service: string;
  status: "ok" | "degraded" | "down";
  latencyMs: number | null;
  error?: string;
  detail?: { db?: string; queue?: string; version?: string; uptime?: number };
}
interface Report {
  status: "ok" | "degraded" | "down";
  generatedAt: string;
  services: Service[];
}

const COLOR: Record<Report["status"], { bg: string; label: string }> = {
  ok:       { bg: "#10b981", label: "All systems operational" },
  degraded: { bg: "#f59e0b", label: "Degraded performance" },
  down:     { bg: "#ef4444", label: "Major outage" },
};

const DOT: Record<Service["status"], string> = {
  ok:       "bg-emerald-500",
  degraded: "bg-amber-500",
  down:     "bg-red-500",
};

async function fetchReport(): Promise<Report | null> {
  try {
    const r = await fetch(`${GATEWAY_URL}/api/status`, { next: { revalidate: 10 } });
    if (!r.ok && r.status !== 503) return null;
    return (await r.json()) as Report;
  } catch {
    return null;
  }
}

export default async function StatusPage() {
  const report = await fetchReport();
  if (!report) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-zinc-50 p-6">
        <div className="max-w-xl w-full rounded-lg border border-zinc-200 bg-white p-6 text-sm">
          <h1 className="text-xl font-semibold text-red-600">Status check unavailable</h1>
          <p className="mt-2 text-zinc-600">The status aggregator did not respond. Either the gateway is down or this page can&apos;t reach it.</p>
        </div>
      </div>
    );
  }
  const overall = COLOR[report.status];

  return (
    <div className="min-h-screen bg-zinc-50 dark:bg-zinc-950 px-6 py-12 font-sans">
      <div className="max-w-3xl mx-auto space-y-6">
        <header>
          <h1 className="text-3xl font-semibold">Callora Status</h1>
          <p className="text-sm text-zinc-500 mt-1">
            Live system status. Updated every 10 seconds.
          </p>
        </header>

        <div
          className="rounded-lg p-4 text-white text-center font-semibold"
          style={{ background: overall.bg }}
        >
          {overall.label}
        </div>

        <div className="rounded-lg border border-zinc-200 dark:border-zinc-800 divide-y divide-zinc-200 dark:divide-zinc-800 bg-white dark:bg-zinc-900">
          {report.services.map((s) => (
            <div key={s.service} className="px-4 py-3 flex items-center justify-between text-sm">
              <div className="flex items-center gap-3">
                <span className={`inline-block w-2 h-2 rounded-full ${DOT[s.status]}`} />
                <span className="font-medium">{s.service}</span>
                {s.detail?.version && <span className="text-xs text-zinc-400 font-mono">{s.detail.version.slice(0, 8)}</span>}
              </div>
              <div className="text-xs text-zinc-500 flex items-center gap-3">
                {s.detail?.db && <span>db {s.detail.db}</span>}
                {s.detail?.queue && <span>queue {s.detail.queue}</span>}
                <span>{s.latencyMs !== null ? `${s.latencyMs}ms` : "—"}</span>
                {s.error && <span className="text-red-500">{s.error}</span>}
              </div>
            </div>
          ))}
        </div>

        <footer className="text-xs text-zinc-500 text-center">
          Snapshot at {new Date(report.generatedAt).toLocaleString()}
        </footer>
      </div>
    </div>
  );
}

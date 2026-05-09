import { platformFetch } from "@/lib/platformApi";

type Metrics = {
  totalOrgs: number;
  activeOrgs: number;
  trialingOrgs: number;
  pastDueOrgs: number;
  suspendedOrgs: number;
  mrrCents: number;
  trialsExpiringSoon: number;
};

export const metadata = {
  title: "Dashboard · Callora Admin",
};

export default async function Dashboard() {
  const metrics = (await platformFetch("/metrics")) as Metrics;
  const cards: Array<{ label: string; value: string | number; tone?: "default" | "warn" | "danger" }> = [
    { label: "Total Tenants", value: metrics.totalOrgs },
    { label: "Active", value: metrics.activeOrgs },
    { label: "Trialing", value: metrics.trialingOrgs },
    { label: "Past Due", value: metrics.pastDueOrgs, tone: "warn" },
    { label: "Suspended", value: metrics.suspendedOrgs, tone: "danger" },
    { label: "MRR", value: `$${(metrics.mrrCents / 100).toFixed(2)}` },
    { label: "Trials Expiring (7d)", value: metrics.trialsExpiringSoon, tone: "warn" },
  ];

  const toneClasses: Record<string, string> = {
    default: "text-ink-900",
    warn: "text-warning",
    danger: "text-danger",
  };

  return (
    <div className="max-w-page">
      <p className="font-mono text-[11px] uppercase tracking-[0.12em] text-ink-500 mb-2">
        Platform overview
      </p>
      <h1 className="text-h2 font-bold text-ink-900 mb-1">Dashboard</h1>
      <p className="text-ink-600 mb-8">
        Live snapshot of organizations, billing health, and trial conversion.
      </p>

      <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
        {cards.map((c) => (
          <div
            key={c.label}
            className="rounded-xl border border-ink-200 bg-white p-5 transition hover:shadow-tile"
          >
            <div className="font-mono text-[10px] uppercase tracking-[0.10em] text-ink-500">
              {c.label}
            </div>
            <div
              className={`mt-2 text-3xl font-bold tracking-tight ${
                toneClasses[c.tone || "default"]
              }`}
            >
              {c.value}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

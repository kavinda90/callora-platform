import { getPlanUsage } from "@/app/actions/usage";

const LABELS: Record<string, string> = { calls: "Calls", minutes: "Call minutes", leads: "Leads", searches: "Lead searches", emails: "Emails" };
const count = (n: number) => n.toLocaleString("en-US");

function Row({ label, text, percent }: { label: string; text: string; percent: number | null }) {
  return (
    <li>
      <div className="flex items-center justify-between text-sm">
        <span className="font-medium text-ink-900">{label}</span>
        <span className="text-ink-500">{text}</span>
      </div>
      {percent !== null && (
        <div className="mt-2 h-2 w-full overflow-hidden rounded-full bg-ink-200">
          <div
            role="progressbar"
            aria-label={label}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={percent}
            className={`h-full ${percent >= 100 ? "bg-red-600" : percent >= 80 ? "bg-amber-500" : "bg-emerald-600"}`}
            style={{ width: `${percent}%` }}
          />
        </div>
      )}
    </li>
  );
}

/** What is used of the plan's monthly limits, on the billing page (CAL-287). */
export default async function PlanUsageCard() {
  const usage = await getPlanUsage();
  if (!usage) return null;
  return (
    <div className="rounded-xl border border-ink-200 bg-white p-6">
      <h2 className="text-sm text-ink-500">{usage.trial ? "Used in your trial" : "Used this month"}</h2>
      <ul className="mt-4 space-y-4">
        {usage.items.map(({ key, used, limit }) => (
          <Row
            key={key}
            label={LABELS[key] ?? key}
            text={limit === null ? count(used) : `${count(used)} of ${count(limit)}`}
            percent={limit === null ? null : limit > 0 ? Math.min(100, Math.floor((used / limit) * 100)) : 100}
          />
        ))}
        <Row label="AI usage" text={usage.aiPercent === null ? "No limit" : `${usage.aiPercent}%`} percent={usage.aiPercent} />
      </ul>
      <p className="mt-4 text-xs text-ink-500">
        {usage.trial
          ? "Your trial includes 25 calls, 50 leads and some AI usage in total. "
          : "These limits start again on the 1st of each month. "}
        The AI needs usage to score leads, summarise calls and write emails.
      </p>
    </div>
  );
}

import Link from "next/link";
import { Card } from "@/components/ui/card";
import { getSpendCap } from "@/app/actions/spend-cap";

function fmt(cents: number): string {
 return `$${(cents / 100).toFixed(2)}`;
}

function ProgressBar({
 current,
 cap,
 label,
}: {
 current: number;
 cap: number;
 label: string;
}) {
 const pct = cap > 0 ? Math.min(100, Math.round((current / cap) * 100)) : 0;
 const blocked = cap > 0 && current >= cap;
 const warning = !blocked && pct >= 80;

 const color = blocked
 ? "bg-red-500"
 : warning
 ? "bg-amber-500"
 : "bg-red-500 ";

 const statusLabel = blocked
 ? "Cap reached — calls paused"
 : warning
 ? "Approaching cap"
 : "Within cap";

 const statusClass = blocked
 ? "text-red-600 "
 : warning
 ? "text-amber-600 "
 : "text-ink-500 ";

 return (
 <div>
 <div className="flex items-center justify-between text-sm">
 <span className="font-medium text-ink-900 ">{label}</span>
 <span className="text-ink-500 ">
 {fmt(current)} / {cap > 0 ? fmt(cap) : "no cap"}
 </span>
 </div>
 <div className="mt-2 h-2 w-full overflow-hidden rounded-full bg-ink-200 ">
 <div
 className={`h-full ${color} transition-all`}
 style={{ width: `${pct}%` }}
 aria-valuemin={0}
 aria-valuemax={100}
 aria-valuenow={pct}
 role="progressbar"
 />
 </div>
 <p className={`mt-1 text-xs ${statusClass}`}>{statusLabel}</p>
 </div>
 );
}

/**
 * Settings → Usage & Spend Cap card. Pulls live counters from
 * `/api/billing/spend-cap`. Falls back to a quiet
 * placeholder if the service is unreachable so the rest of the settings
 * page still renders.
 */
export default async function SpendCapCard() {
 const cap = await getSpendCap();

 return (
 <Card extra="p-0">
 <div className="border-b border-ink-200 px-6 py-5 ">
 <div className="flex items-center justify-between">
 <div>
 <h2 className="text-lg font-bold text-ink-900 ">
 Usage & Spend Cap
 </h2>
 <p className="mt-1 text-sm text-ink-700 ">
 There is a limit for each day and for each month. Calls and AI pause when one is reached. Days start at
 midnight UTC.
 </p>
 </div>
 <Link
 href="/billing"
 className="text-sm font-semibold text-red-500 hover:underline "
 >
 Manage billing
 </Link>
 </div>
 </div>
 <div className="space-y-5 px-6 py-5">
 {cap?.trial ? (
 <p className="text-sm text-ink-700">
 Your trial includes 25 calls of up to 2 minutes and 50 leads in total. Lead searches, AI and emails have a
 limit too. A call that reaches 2 minutes ends by itself. Choose a plan on the Billing page to get more.
 </p>
 ) : cap ? (
 <>
 <ProgressBar
 label="Today"
 current={cap.currentDayCents}
 cap={cap.dailyCapCents}
 />
 <ProgressBar
 label="This month"
 current={cap.currentMonthCents}
 cap={cap.monthlyCapCents}
 />
 </>
 ) : (
 <p className="text-sm text-ink-500 ">
 Usage data is temporarily unavailable. Refresh in a moment.
 </p>
 )}
 </div>
 </Card>
 );
}

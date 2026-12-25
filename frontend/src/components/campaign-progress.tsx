interface CampaignProgressProps {
 completed: number;
 total: number;
}

export function CampaignProgress({ completed, total }: CampaignProgressProps) {
 const pct = total > 0 ? Math.min(100, Math.round((completed / total) * 100)) : 0;

 return (
 <div className="bg-white border border-ink-200 rounded-xl p-5">
 <div className="flex items-center justify-between mb-2">
 <p className="text-sm font-medium text-ink-700 ">
 Calling leads…
 </p>
 <p className="text-sm text-ink-500 ">
 {completed} / {total} calls completed
 </p>
 </div>
 <div className="w-full h-2 rounded-full bg-ink-100 overflow-hidden">
 <div
 className="h-full bg-red-500 transition-all duration-500"
 style={{ width: `${pct}%` }}
 />
 </div>
 </div>
 );
}

export function UnknownResultsNotice({ count }: { count: number }) {
 return (
 <div className="rounded-xl border border-amber-200 bg-amber-50 px-5 py-3 text-sm text-amber-700">
 {count} {count === 1 ? "lead" : "leads"}: result unknown, may have been contacted.
 </div>
 );
}

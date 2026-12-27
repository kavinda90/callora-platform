import { unstable_rethrow } from "next/navigation";
import { fetchWithAuth } from "@/lib/api";
import { CallVolumeChart } from "./CallVolumeChart";
import { OutcomeDonut } from "./OutcomeDonut";
import { FunnelDisplay } from "./FunnelDisplay";
import { CampaignTable } from "./CampaignTable";
import { DateRangePicker } from "./DateRangePicker";

export default async function AnalyticsPage({
 searchParams,
}: {
 searchParams: Promise<{ from?: string; to?: string }>;
}) {
 const sp = await searchParams;
 const qs = new URLSearchParams();
 if (sp.from) qs.set("from", sp.from);
 if (sp.to) qs.set("to", sp.to);
 const path = qs.toString() ? `/analytics?${qs.toString()}` : "/analytics";

 let data: any;
 try {
 data = await fetchWithAuth(path);
 } catch (error) {
  unstable_rethrow(error);
 console.error("Analytics Fetch Error:", error);
 return (
 <div className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700 ">
 Failed to load analytics data. Please refresh the page.
 </div>
 );
 }

 if (!data) return null;

 const { callVolume, outcomeDistribution, funnel, campaigns, avgCallDuration } = data;

 return (
 <div className="p-6 space-y-8">
 <div className="flex flex-wrap items-start justify-between gap-3">
 <div>
 <h1 className="text-2xl font-semibold text-ink-900 ">Analytics</h1>
 <p className="mt-1 text-sm text-ink-500 ">
 Call performance across all campaigns.
 </p>
 </div>
 <DateRangePicker />
 </div>

 <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
 <StatCard title="Avg Call Duration" value={formatDuration(avgCallDuration ?? 0)} icon={
 <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.75}>
 <path strokeLinecap="round" strokeLinejoin="round" d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z" />
 </svg>
 } />
 </div>

 <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
 <div className="bg-white border border-ink-200 rounded-xl p-6">
 <h2 className="text-sm font-semibold text-ink-900 mb-4">Call Volume (Last 30 Days)</h2>
 <CallVolumeChart data={callVolume} />
 </div>
 <div className="bg-white border border-ink-200 rounded-xl p-6">
 <h2 className="text-sm font-semibold text-ink-900 mb-4">Call Outcomes</h2>
 <OutcomeDonut data={outcomeDistribution} />
 </div>
 </div>

 <div className="bg-white border border-ink-200 rounded-xl p-6">
 <h2 className="text-sm font-semibold text-ink-900 mb-4">Lead Conversion Funnel</h2>
 <FunnelDisplay funnel={funnel} />
 </div>

 <div className="bg-white border border-ink-200 rounded-xl p-6">
 <h2 className="text-sm font-semibold text-ink-900 mb-4">Campaign Performance</h2>
 <CampaignTable campaigns={campaigns} />
 </div>
 </div>
 );
}

function StatCard({ title, value, icon }: { title: string; value: string; icon: React.ReactNode }) {
 return (
 <div className="bg-white border border-ink-200 rounded-xl p-5">
 <div className="flex items-center justify-between mb-3">
 <span className="text-xs font-medium text-ink-500 uppercase tracking-wide">{title}</span>
 <div className="w-8 h-8 rounded-lg flex items-center justify-center bg-ink-100 text-ink-400">
 {icon}
 </div>
 </div>
 <div className="text-2xl font-bold text-ink-900">{value}</div>
 </div>
 );
}

function formatDuration(seconds: number) {
 if (seconds < 60) return `${seconds}s`;
 return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

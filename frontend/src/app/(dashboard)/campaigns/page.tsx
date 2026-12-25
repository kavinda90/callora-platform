import { unstable_rethrow } from "next/navigation";
import Link from "next/link";
import { format } from "date-fns";
import { fetchWithAuth } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { Megaphone } from "lucide-react";

const STATUS_STYLES: Record<string, string> = {
 COMPLETED: "bg-emerald-50 text-emerald-700 ring-1 ring-emerald-200",
 RUNNING: "bg-red-50 text-red-500 ring-1 ring-red-200",
 CALLING: "bg-red-50 text-red-500 ring-1 ring-red-200",
 SCRAPING: "bg-amber-50 text-amber-700 ring-1 ring-amber-200",
 FAILED: "bg-red-50 text-red-700 ring-1 ring-red-200",
 DRAFT: "bg-ink-100 text-ink-700 ring-1 ring-ink-200",
 READY: "bg-ink-100 text-ink-700 ring-1 ring-ink-200",
 PAUSED_QUOTA: "bg-amber-50 text-amber-700 ring-1 ring-amber-200",
 STOPPED: "bg-amber-50 text-amber-700 ring-1 ring-amber-200",
};

export default async function CampaignsPage() {
 let campaigns: any[] = [];
 try {
 campaigns = await fetchWithAuth("/campaigns");
 } catch (error) {
  unstable_rethrow(error);
 console.error("Fetch Error:", error);
 return (
 <div className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700 ">
 Failed to load campaigns. Please refresh the page.
 </div>
 );
 }

 return (
 <div className="space-y-6">
 {/* Page header */}
 <div className="flex items-center justify-between">
 <div>
 <h1 className="text-2xl font-semibold text-ink-900 ">Campaigns</h1>
 <p className="mt-1 text-sm text-ink-500 ">Manage your outreach campaigns.</p>
 </div>
 <Button asChild>
 <Link href="/campaigns/new">
 <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
 <path strokeLinecap="round" strokeLinejoin="round" d="M12 4v16m8-8H4" />
 </svg>
 New Campaign
 </Link>
 </Button>
 </div>

 {/* Empty state */}
 {!campaigns || campaigns.length === 0 ? (
 <div className="rounded-2xl border border-dashed border-ink-200 bg-white px-6 py-12 text-center">
 <div className="mx-auto mb-4 flex h-12 w-12 items-center justify-center rounded-xl bg-red-50 text-red-500">
 <Megaphone className="h-6 w-6" />
 </div>
 <h2 className="font-sans text-lg font-semibold text-ink-900">No campaigns yet</h2>
 <p className="mx-auto mt-2 max-w-[40ch] text-sm text-ink-500">
 Launch your first AI calling campaign in under 2 minutes.
 </p>
 <Button asChild className="mt-5">
 <Link href="/campaigns/new">Create your first campaign</Link>
 </Button>
 </div>
 ) : (
 <div className="bg-white border border-ink-200 rounded-xl overflow-hidden">
 <table className="min-w-full divide-y divide-ink-100">
 <thead>
 <tr className="bg-ink-50 ">
 <th className="px-6 py-3 text-left text-xs font-semibold text-ink-500 uppercase tracking-wide">Campaign</th>
 <th className="px-6 py-3 text-left text-xs font-semibold text-ink-500 uppercase tracking-wide">Type</th>
 <th className="px-6 py-3 text-left text-xs font-semibold text-ink-500 uppercase tracking-wide">Status</th>
 <th className="px-6 py-3 text-left text-xs font-semibold text-ink-500 uppercase tracking-wide">Leads</th>
 <th className="px-6 py-3 text-left text-xs font-semibold text-ink-500 uppercase tracking-wide">Created</th>
 <th className="px-6 py-3 text-right text-xs font-semibold text-ink-500 uppercase tracking-wide">Actions</th>
 </tr>
 </thead>
 <tbody className="divide-y divide-ink-100">
 {campaigns.map((campaign) => (
 <tr key={campaign.id} className="hover:bg-ink-50 transition-colors">
 <td className="px-6 py-4">
 <span className="text-sm font-medium text-ink-900 ">{campaign.name}</span>
 </td>
 <td className="px-6 py-4">
 <span className={`inline-flex items-center rounded-md px-2 py-0.5 text-xs font-medium ring-1 ${
 campaign.type === "CSV"
 ? "bg-emerald-50 text-emerald-700 ring-emerald-200"
 : "bg-violet-50 text-violet-700 ring-violet-200"
 }`}>
 {campaign.type === "CSV" ? "CSV Import" : "AI Leads"}
 </span>
 </td>
 <td className="px-6 py-4">
 <span className={`inline-flex items-center rounded-md px-2 py-0.5 text-xs font-medium ${
 STATUS_STYLES[campaign.status] || STATUS_STYLES.DRAFT
 }`}>
 {campaign.status === "PAUSED_QUOTA" ? "PAUSED" : campaign.status}
 </span>
 {campaign.status === "STOPPED" && (
 <p className="mt-1 text-xs text-ink-500">Stopped before finishing. Press Start to continue.</p>
 )}
 </td>
 <td className="px-6 py-4 text-sm text-ink-700">
 {campaign._count?.leads || 0}
 </td>
 <td className="px-6 py-4 text-sm text-ink-500">
 {format(new Date(campaign.createdAt), "MMM d, yyyy")}
 </td>
 <td className="px-6 py-4 text-right">
 <Link
 href={`/campaigns/${campaign.id}`}
 className="text-sm font-medium text-red-500 hover:text-red-600"
 >
 View
 </Link>
 </td>
 </tr>
 ))}
 </tbody>
 </table>
 </div>
 )}
 </div>
 );
}

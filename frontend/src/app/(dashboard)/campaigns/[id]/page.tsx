import { PausedReason } from "@/components/paused-reason";
import { ApiError, fetchWithAuth } from "@/lib/api";
import { getCampaignProgress } from "@/app/actions/campaign";
import { CampaignControls } from "@/components/campaign-controls";
import { FindLeadsForm } from "@/components/find-leads-form";
import { canStartWork } from "@/lib/campaignStatus";
import { LeadCallDetails, LeadStatusBadge } from "@/components/lead-call-details";
import { CsvImport } from "@/components/csv-import";
import { CampaignRefresher } from "@/components/campaign-refresh";
import { CampaignProgress, UnknownResultsNotice } from "@/components/campaign-progress";
import { format } from "date-fns";
import Link from "next/link";
import { notFound, unstable_rethrow } from "next/navigation";

const STATUS_STYLES: Record<string, string> = {
 COMPLETED: "bg-emerald-50 text-emerald-700 ring-1 ring-emerald-200 ",
 RUNNING: "bg-red-50 text-red-500 ring-1 ring-red-200 ",
 CALLING: "bg-red-50 text-red-500 ring-1 ring-red-200 ",
 SCRAPING: "bg-amber-50 text-amber-700 ring-1 ring-amber-200 ",
 FAILED: "bg-red-50 text-red-700 ring-1 ring-red-200 ",
 DRAFT: "bg-ink-100 text-ink-700 ring-1 ring-ink-200 ",
 READY: "bg-ink-100 text-ink-700 ring-1 ring-ink-200 ",
 PAUSED_QUOTA: "bg-amber-50 text-amber-700 ring-1 ring-amber-200 ",
 STOPPED: "bg-amber-50 text-amber-700 ring-1 ring-amber-200 ",
};

type LeadRow = { status: string; phone?: string | null; nextCallAt?: string | null };

export default async function CampaignDetailPage({
 params,
}: {
 params: Promise<{ id: string }>;
}) {
 const { id } = await params;
 let campaign;
 try {
 campaign = await fetchWithAuth(`/campaigns/${id}`);
 } catch (error) {
  unstable_rethrow(error);
 if (error instanceof ApiError && error.status === 404) notFound();
 console.error("Fetch Error:", error);
 return (
 <div className="space-y-3">
 <Link href="/campaigns" className="text-xs text-ink-400 hover:text-ink-700">Campaigns</Link>
 <p className="text-sm text-ink-700">This campaign can&apos;t be loaded right now. The page keeps trying.</p>
 <CampaignRefresher status="RUNNING" seconds={60} />
 </div>
 );
 }

 if (!campaign) notFound();

 let pendingFollowUps = { total: 0 };
 try {
 pendingFollowUps = await fetchWithAuth(`/campaigns/${id}/followups/pending`);
 } catch (err) {
  unstable_rethrow(err);
 // non-fatal
 }

 const isCalling = campaign.status === "RUNNING" || campaign.status === "CALLING";
 let progress = { completed: 0, total: 0 };
 if (isCalling) {
 try {
 progress = (await getCampaignProgress(id)).progress ?? progress;
 } catch (err) {
  unstable_rethrow(err);
 // non-fatal
 }
 }

 const isCSV = campaign.type === "CSV";
 // The leads that Start Calls picks up.
 const now = new Date().getTime();
 const leads: LeadRow[] = campaign.leads ?? [];
 const dueAt = (lead: LeadRow) =>
 lead.status === "PENDING_CALL_WINDOW" && lead.nextCallAt ? new Date(lead.nextCallAt).getTime() : null;
 const waitingCount = leads.filter((lead) => {
 if (!lead.phone) return false;
 // A retry scheduled for later waits for its time.
 if (lead.status === "PENDING_RETRY") return !lead.nextCallAt || new Date(lead.nextCallAt).getTime() <= now;
 const due = dueAt(lead);
 return lead.status === "NEW" || (due !== null && due <= now);
 }).length;
 // These start by themselves, unless they were due over a week ago (campaign-service, sweep.ts).
 const postponedCount =
 campaign.status === "COMPLETED"
 ? leads.filter((lead) => lead.phone && (dueAt(lead) ?? 0) > now - 7 * 24 * 60 * 60 * 1000).length
 : 0;
 const unreadableCount = leads.filter((lead) => lead.status === "INVALID_PHONE").length;
 const unknownCount =
 campaign.leads?.filter((lead: { status: string }) => lead.status === "CALL_UNKNOWN").length ?? 0;

 return (
 <div className="space-y-6">
 {/* Breadcrumb + header */}
 <div>
 <Link href="/campaigns" className="inline-flex items-center gap-1 text-xs text-ink-400 hover:text-ink-700 mb-3">
 <svg className="w-3 h-3" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
 <path strokeLinecap="round" strokeLinejoin="round" d="M15 19l-7-7 7-7" />
 </svg>
 Campaigns
 </Link>

 <div className="flex items-start justify-between gap-4">
 <div className="flex items-center gap-3 flex-wrap">
 <h1 className="text-2xl font-semibold text-ink-900 ">{campaign.name}</h1>
 <span className={`inline-flex items-center rounded-md px-2 py-0.5 text-xs font-medium ring-1 ${
 isCSV
 ? "bg-emerald-50 text-emerald-700 ring-emerald-200 "
 : "bg-violet-50 text-violet-700 ring-violet-200 "
 }`}>
 {isCSV ? "CSV Import" : "AI Leads"}
 </span>
 <span className={`inline-flex items-center rounded-md px-2 py-0.5 text-xs font-medium ${
 STATUS_STYLES[campaign.status] || STATUS_STYLES.DRAFT
 }`}>
 {campaign.status === "PAUSED_QUOTA" ? "PAUSED" : campaign.status}
 </span>
 </div>

 <div className="flex items-center gap-2 flex-shrink-0">
 <CampaignRefresher status={campaign.status} />
 {isCSV && <CsvImport campaignId={campaign.id} />}
 <CampaignControls
 campaignId={campaign.id}
 status={campaign.status}
 leadsCount={campaign.leads?.length || 0}
 waitingCount={waitingCount}
 postponedCount={postponedCount}
 pendingFollowUps={pendingFollowUps.total}
 />
 </div>
 </div>

 <p className="text-sm text-ink-400 mt-1">
 Created {campaign.createdAt ? format(new Date(campaign.createdAt), "PPP") : "-"}
 </p>
 {postponedCount > 0 && (
 <p className="text-sm text-ink-600 mt-1">
 {postponedCount === 1
 ? "1 call is postponed. It starts by itself during calling hours."
 : `${postponedCount} calls are postponed. They start by themselves during calling hours.`}
 </p>
 )}
 {campaign.status === "STOPPED" && !campaign.stopReason && (
 <p className="text-sm text-amber-700 mt-1">Stopped before finishing. Press Start to continue.</p>
 )}
 </div>

 <PausedReason reason={campaign.stopReason} />

 {unknownCount > 0 && <UnknownResultsNotice count={unknownCount} />}

 {unreadableCount > 0 && (
 <div className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-700">
 {unreadableCount} lead(s) were not called because the phone number can&apos;t be read.
 {isCSV &&
 " To call them, correct the number (+ and the country code, without an extension) and add it again with Upload CSV."}
 </div>
 )}

 {/* Progress while calling; CampaignRefresher reloads it */}
 {isCalling && <CampaignProgress completed={progress.completed} total={progress.total} />}

 {/* Info box */}
 {isCSV ? (
 <div className="bg-white border border-ink-200 rounded-xl p-5">
 <p className="text-sm font-medium text-ink-700 mb-1">CSV Import Campaign</p>
 <p className="text-sm text-ink-500 ">
 Leads are manually uploaded via CSV. Use the <strong className="text-ink-700 ">Upload CSV</strong> button to add contacts, then click <strong className="text-ink-700 ">Start Calls</strong> when ready.
 </p>
 </div>
 ) : (
 <div className="bg-white border border-ink-200 rounded-xl p-5">
 <p className="text-xs font-semibold text-ink-400 uppercase tracking-wide mb-2">Targeting Prompt</p>
 <p className="text-sm text-ink-700 leading-relaxed">
 {campaign.prompt || <span className="text-ink-400 italic">No prompt specified.</span>}
 </p>
 </div>
 )}

 {!isCSV && canStartWork(campaign.status) && <FindLeadsForm campaignId={campaign.id} />}

 {/* Leads table */}
 <div>
 <div className="flex items-center justify-between mb-3">
 <h2 className="text-sm font-semibold text-ink-900 ">
 Leads <span className="text-ink-400 font-normal">({campaign.leads?.length || 0})</span>
 </h2>
 </div>

 <div className="bg-white border border-ink-200 rounded-xl overflow-hidden">
 <table className="min-w-full divide-y divide-ink-100 ">
 <thead>
 <tr className="bg-ink-50 ">
 <th className="px-6 py-3 text-left text-xs font-semibold text-ink-500 uppercase tracking-wide">Contact</th>
 <th className="px-6 py-3 text-left text-xs font-semibold text-ink-500 uppercase tracking-wide">Status</th>
 <th className="px-6 py-3 text-left text-xs font-semibold text-ink-500 uppercase tracking-wide">Score</th>
 <th className="px-6 py-3 text-left text-xs font-semibold text-ink-500 uppercase tracking-wide">
 {isCSV ? "Notes" : "Summary"}
 </th>
 </tr>
 </thead>
 <tbody className="divide-y divide-ink-100 ">
 {!campaign.leads || campaign.leads.length === 0 ? (
 <tr>
 <td colSpan={4} className="px-6 py-16 text-center">
 <div className="flex flex-col items-center gap-2">
 <div className="w-10 h-10 rounded-full bg-ink-100 flex items-center justify-center">
 <svg className="w-5 h-5 text-ink-400 " fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.75}>
 <path strokeLinecap="round" strokeLinejoin="round" d="M17 20h5v-2a3 3 0 00-5.356-1.857M17 20H7m10 0v-2c0-.656-.126-1.283-.356-1.857M7 20H2v-2a3 3 0 015.356-1.857M7 20v-2c0-.656.126-1.283.356-1.857m0 0a5.002 5.002 0 019.288 0M15 7a3 3 0 11-6 0 3 3 0 016 0z" />
 </svg>
 </div>
 <p className="text-sm font-medium text-ink-500 ">No leads yet</p>
 <p className="text-xs text-ink-400 ">
 {isCSV ? "Upload a CSV file to add contacts." : "Enter a business type and a place, then click Find Leads."}
 </p>
 </div>
 </td>
 </tr>
 ) : (
 campaign.leads.map((lead: any) => (
 <tr key={lead.id} className="hover:bg-ink-50 transition-colors">
 <td className="px-6 py-4">
 <div className="text-sm font-medium text-ink-900 ">{lead.businessName}</div>
 <div className="text-xs text-ink-400 mt-0.5">{lead.phone}</div>
 </td>
 <td className="px-6 py-4">
 <LeadStatusBadge status={lead.status} unknownSince={lead.unknownSince} />
 </td>
 <td className="px-6 py-4 text-sm text-ink-700 font-medium">
 {lead.interestScore > 0 ? `${lead.interestScore}/10` : <span className="text-ink-300 ">—</span>}
 </td>
 <td className="px-6 py-4 text-sm text-ink-500 max-w-xs truncate">
 {isCSV
 ? lead.notes || <span className="text-ink-300 ">—</span>
 : lead.calls?.[0]?.summary || <span className="text-ink-300 ">—</span>}
 </td>
 </tr>
 ))
 )}
 </tbody>
 </table>
 </div>
 </div>

 <LeadCallDetails leads={campaign.leads || []} />
 </div>
 );
}

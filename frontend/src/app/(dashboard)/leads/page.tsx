import { fetchWithAuth } from "@/lib/api";
import { LeadsBulkList } from "@/components/leads-bulk-list";

export default async function LeadsPage() {
 let leads: any[] = [];
 try {
 leads = await fetchWithAuth("/leads");
 } catch (error) {
 console.error("Fetch Error:", error);
 return (
 <div className="p-6">
 <div className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700 ">
 Failed to load leads. Please refresh the page.
 </div>
 </div>
 );
 }

 return (
 <div className="p-6 space-y-6">
 <div>
 <h1 className="text-2xl font-semibold text-ink-900 ">All Leads</h1>
 <p className="mt-1 text-sm text-ink-500 ">
 {leads.length > 0
 ? `${leads.length} lead${leads.length !== 1 ? "s" : ""} across all campaigns.`
 : "Leads from all campaigns will appear here."}
 </p>
 </div>

 <div className="bg-white border border-ink-200 rounded-xl overflow-hidden">
 {leads.length === 0 ? (
 <div className="px-6 py-16 text-center">
 <p className="text-sm font-medium text-ink-500 ">No leads yet</p>
 <p className="text-xs text-ink-400 ">Start a campaign to generate leads.</p>
 </div>
 ) : (
 <LeadsBulkList leads={leads} />
 )}
 </div>
 </div>
 );
}

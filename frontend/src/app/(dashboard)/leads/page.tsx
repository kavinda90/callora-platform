import { unstable_rethrow } from "next/navigation";
import Link from "next/link";
import { fetchWithAuth } from "@/lib/api";
import { LeadsBulkList } from "@/components/leads-bulk-list";
import { Button } from "@/components/ui/button";
import { Users } from "lucide-react";

export default async function LeadsPage() {
 let leads: any[] = [];
 try {
 leads = await fetchWithAuth("/leads");
 } catch (error) {
  unstable_rethrow(error);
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

 {leads.length === 0 ? (
 <div className="rounded-2xl border border-dashed border-ink-200 bg-white px-6 py-12 text-center">
 <div className="mx-auto mb-4 flex h-12 w-12 items-center justify-center rounded-xl bg-red-50 text-red-500">
 <Users className="h-6 w-6" />
 </div>
 <h2 className="font-sans text-lg font-semibold text-ink-900">No leads yet</h2>
 <p className="mx-auto mt-2 max-w-[40ch] text-sm text-ink-500">
 Leads come from two places: AI campaigns discover them via Google Places, or you can upload a CSV.
 </p>
 <Button asChild className="mt-5">
 <Link href="/campaigns/new">Upload CSV</Link>
 </Button>
 <p className="mt-3 text-xs text-ink-400">
 <Link href="/campaigns/new" className="text-red-500 hover:underline">
 Discover leads with AI
 </Link>
 </p>
 </div>
 ) : (
 <div className="bg-white border border-ink-200 rounded-xl overflow-hidden">
 <LeadsBulkList leads={leads} />
 </div>
 )}
 </div>
 );
}

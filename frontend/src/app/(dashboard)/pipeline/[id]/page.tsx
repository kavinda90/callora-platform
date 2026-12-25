import { fetchWithAuth } from "@/lib/api";
import { notFound, unstable_rethrow } from "next/navigation";
import Link from "next/link";
import { format } from "date-fns";
import { DealBoard } from "@/components/deal-board";
import { Timeline } from "@/components/timeline/timeline";
import { getDealTimeline } from "@/app/actions/deals";

const STAGE_OPTIONS = ["PROSPECT", "QUALIFIED", "PROPOSAL", "NEGOTIATION", "WON", "LOST"];

const STAGE_STYLES: Record<string, string> = {
 PROSPECT: "bg-ink-100 text-ink-700 ",
 QUALIFIED: "bg-red-50 text-red-500 ",
 PROPOSAL: "bg-amber-50 text-amber-700 ",
 NEGOTIATION: "bg-orange-50 text-orange-700 ",
 WON: "bg-emerald-50 text-emerald-700 ",
 LOST: "bg-red-50 text-red-700 ",
};

export default async function DealDetailPage({ params }: { params: Promise<{ id: string }> }) {
 const { id } = await params;
 let deal: any;
 try {
 deal = await fetchWithAuth(`/deals/${id}`);
 } catch (err) {
  unstable_rethrow(err);
 notFound();
 }
 if (!deal) notFound();

 let timeline: any = { events: [] };
 try {
 timeline = await getDealTimeline(id);
 } catch (err) {
  unstable_rethrow(err);
 timeline = { events: [] };
 }

 return (
 <div className="space-y-6 max-w-2xl">
 {/* Breadcrumb */}
 <div className="flex items-center gap-2 text-sm text-ink-500 ">
 <Link href="/pipeline" className="hover:text-ink-700 ">Pipeline</Link>
 <span>/</span>
 <span className="text-ink-700 ">{deal.title}</span>
 </div>

 {/* Header */}
 <div className="flex items-start justify-between">
 <div>
 <h1 className="text-2xl font-semibold text-ink-900 ">{deal.title}</h1>
 <div className="flex items-center gap-3 mt-1">
 <span className={`text-xs px-2 py-0.5 rounded-full font-medium ${STAGE_STYLES[deal.stage]}`}>
 {deal.stage}
 </span>
 {deal.value && (
 <span className="text-sm font-semibold text-ink-700 ">
 ${deal.value.toLocaleString()}
 </span>
 )}
 {deal.probability != null && (
 <span className="text-sm text-ink-500 ">{deal.probability}% probability</span>
 )}
 </div>
 </div>
 <DealBoard mode="edit" deal={deal} />
 </div>

 {/* Details card */}
 <div className="bg-white border border-ink-200 rounded-xl p-6 space-y-4">
 <div className="grid grid-cols-2 gap-4 text-sm">
 <div>
 <p className="text-xs font-medium text-ink-500 mb-1">Contact</p>
 <Link href={`/contacts/${deal.contact?.id}`} className="text-red-500 hover:text-red-700 ">
 {deal.contact?.businessName}
 </Link>
 {deal.contact?.phone && <p className="text-ink-500 text-xs">{deal.contact.phone}</p>}
 </div>
 <div>
 <p className="text-xs font-medium text-ink-500 mb-1">Assigned To</p>
 <p className="text-ink-700 ">
 {deal.assignedTo?.name || deal.assignedTo?.email || <span className="text-ink-300 ">Unassigned</span>}
 </p>
 </div>
 {deal.closeDate && (
 <div>
 <p className="text-xs font-medium text-ink-500 mb-1">Close Date</p>
 <p className="text-ink-700 ">{format(new Date(deal.closeDate), "MMM d, yyyy")}</p>
 </div>
 )}
 <div>
 <p className="text-xs font-medium text-ink-500 mb-1">Created</p>
 <p className="text-ink-700 ">{format(new Date(deal.createdAt), "MMM d, yyyy")}</p>
 </div>
 </div>

 {deal.notes && (
 <div>
 <p className="text-xs font-medium text-ink-500 mb-1">Notes</p>
 <p className="text-sm text-ink-700 whitespace-pre-wrap">{deal.notes}</p>
 </div>
 )}
 </div>

 <div>
 <h2 className="mb-3 text-lg font-semibold text-ink-900 ">Activity</h2>
 <Timeline events={timeline.events ?? []} />
 </div>
 </div>
 );
}

import { format } from "date-fns";
import { INVALID_PHONE_LABEL, INVALID_PHONE_STYLE } from "@/lib/leadStatus";

const LEAD_STATUS_STYLES: Record<string, string> = {
 QUALIFIED: "bg-emerald-50 text-emerald-700 ring-1 ring-emerald-200 ",
 CALLED: "bg-red-50 text-red-500 ring-1 ring-red-200 ",
 DISQUALIFIED: "bg-red-50 text-red-700 ring-1 ring-red-200 ",
 NEW: "bg-ink-100 text-ink-700 ring-1 ring-ink-200 ",
 INVALID_PHONE: INVALID_PHONE_STYLE,
};

export function LeadsBulkList({ leads }: { leads: any[] }) {
 return (
 <table className="min-w-full divide-y divide-ink-100 ">
 <thead>
 <tr className="bg-ink-50 ">
 <th className="px-6 py-3 text-left text-xs font-semibold text-ink-500 uppercase tracking-wide">Contact</th>
 <th className="px-6 py-3 text-left text-xs font-semibold text-ink-500 uppercase tracking-wide">Campaign</th>
 <th className="px-6 py-3 text-left text-xs font-semibold text-ink-500 uppercase tracking-wide">Status</th>
 <th className="px-6 py-3 text-left text-xs font-semibold text-ink-500 uppercase tracking-wide">Score</th>
 <th className="px-6 py-3 text-left text-xs font-semibold text-ink-500 uppercase tracking-wide">Date</th>
 </tr>
 </thead>
 <tbody className="divide-y divide-ink-100 ">
 {leads.map((lead: any) => (
 <tr key={lead.id} className="hover:bg-ink-50 transition-colors">
 <td className="px-6 py-4">
 <div className="text-sm font-medium text-ink-900 ">{lead.businessName}</div>
 <div className="text-xs text-ink-400 mt-0.5">{lead.phone}</div>
 </td>
 <td className="px-6 py-4 text-sm text-ink-500 ">{lead.campaign?.name || "—"}</td>
 <td className="px-6 py-4">
 <span className={`inline-flex items-center rounded-md px-2 py-0.5 text-xs font-medium ${LEAD_STATUS_STYLES[lead.status] || LEAD_STATUS_STYLES.NEW}`}>
 {lead.status === "INVALID_PHONE" ? INVALID_PHONE_LABEL : lead.status}
 </span>
 </td>
 <td className="px-6 py-4 text-sm font-semibold text-ink-700 ">
 {lead.interestScore > 0 ? `${lead.interestScore}/10` : "—"}
 </td>
 <td className="px-6 py-4 text-sm text-ink-400 ">
 {lead.createdAt ? format(new Date(lead.createdAt), "MMM d, yyyy") : "—"}
 </td>
 </tr>
 ))}
 </tbody>
 </table>
 );
}

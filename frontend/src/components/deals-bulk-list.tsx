import Link from "next/link";

/** The deals as a table, below the board on the pipeline page. */
export function DealsBulkList({ deals }: { deals: any[] }) {
 return (
 <div className="bg-white border border-ink-200 rounded-xl overflow-hidden">
 <table className="min-w-full divide-y divide-ink-100 ">
 <thead>
 <tr className="bg-ink-50 ">
 <th className="px-6 py-3 text-left text-xs font-semibold text-ink-500 uppercase tracking-wide">Title</th>
 <th className="px-6 py-3 text-left text-xs font-semibold text-ink-500 uppercase tracking-wide">Stage</th>
 <th className="px-6 py-3 text-left text-xs font-semibold text-ink-500 uppercase tracking-wide">Value</th>
 <th className="px-6 py-3 text-left text-xs font-semibold text-ink-500 uppercase tracking-wide">Contact</th>
 </tr>
 </thead>
 <tbody className="divide-y divide-ink-100 ">
 {deals.map((d) => (
 <tr key={d.id} className="hover:bg-ink-50 ">
 <td className="px-6 py-3 text-sm">
 <Link href={`/pipeline/${d.id}`} className="font-medium text-ink-900 hover:text-red-600">
 {d.title}
 </Link>
 </td>
 <td className="px-6 py-3 text-xs text-ink-700 ">{d.stage}</td>
 <td className="px-6 py-3 text-sm text-ink-700 ">
 {d.value ? `$${Number(d.value).toLocaleString()}` : "—"}
 </td>
 <td className="px-6 py-3 text-sm text-ink-500 ">
 {d.contact?.businessName || "—"}
 </td>
 </tr>
 ))}
 </tbody>
 </table>
 </div>
 );
}

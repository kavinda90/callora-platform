import { unstable_rethrow } from "next/navigation";
import Link from "next/link";
import { format } from "date-fns";
import { listLists } from "@/app/actions/email-marketing";

export const dynamic = "force-dynamic";

export default async function ListsPage() {
 let items: any[] = [];
 try {
 const res = await listLists({ limit: 200 });
 items = res.items ?? [];
 } catch (err) {
  unstable_rethrow(err);
 console.error("Lists page:", err);
 }

 return (
 <div className="space-y-6">
 <div className="flex items-center justify-between">
 <div>
 <h1 className="text-2xl font-semibold text-ink-900 ">Recipient Lists</h1>
 <p className="mt-1 text-sm text-ink-500 ">
 Manage the lists you send campaigns to.
 </p>
 </div>
 <Link
 href="/email-marketing/lists/new"
 className="inline-flex items-center gap-1.5 rounded-lg bg-red-500 px-4 py-2 text-sm font-medium text-white hover:bg-red-600"
 >
 New List
 </Link>
 </div>

 {items.length === 0 ? (
 <div className="rounded-xl border border-dashed border-ink-200 p-10 text-center text-sm text-ink-500 ">
 No lists yet. Create your first one.
 </div>
 ) : (
 <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
 {items.map((l) => (
 <Link
 key={l.id}
 href={`/email-marketing/lists/${l.id}`}
 className="bg-white border border-ink-200 rounded-xl p-5 hover:shadow-sm hover:border-red-300 transition-colors"
 >
 <h3 className="text-sm font-semibold text-ink-900 truncate">{l.name}</h3>
 {l.description && (
 <p className="mt-1 text-xs text-ink-500 line-clamp-2">
 {l.description}
 </p>
 )}
 <div className="mt-4 flex items-center justify-between text-xs text-ink-500 ">
 <span>{(l.memberCount ?? 0).toLocaleString()} members</span>
 <span>{format(new Date(l.createdAt), "MMM d, yyyy")}</span>
 </div>
 </Link>
 ))}
 </div>
 )}
 </div>
 );
}

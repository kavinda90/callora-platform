"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { format } from "date-fns";
import { createDeal, updateDeal, deleteDeal } from "@/app/actions/deals";
import { getContacts } from "@/app/actions/contacts";

const STAGES = ["PROSPECT", "QUALIFIED", "PROPOSAL", "NEGOTIATION", "WON", "LOST"] as const;

const STAGE_STYLES: Record<string, string> = {
 PROSPECT: "bg-ink-100 text-ink-700 ",
 QUALIFIED: "bg-red-50 text-red-500 ",
 PROPOSAL: "bg-amber-50 text-amber-700 ",
 NEGOTIATION: "bg-orange-50 text-orange-700 ",
 WON: "bg-emerald-50 text-emerald-700 ",
 LOST: "bg-red-50 text-red-700 ",
};

const inputCls = "w-full rounded-lg border border-ink-200 bg-white px-3 py-2 text-sm text-ink-900 placeholder:text-ink-400 focus:border-red-500 focus:outline-none focus:ring-1 focus:ring-red-500";

type Props =
 | { mode: "create-button" }
 | { mode: "card"; deal: any }
 | { mode: "edit"; deal: any };

export function DealBoard(props: Props) {
 const router = useRouter();
 const [showForm, setShowForm] = useState(false);
 const [loading, setLoading] = useState(false);
 const [contacts, setContacts] = useState<any[]>([]);
 const [stageChanging, setStageChanging] = useState(false);

 async function loadContacts() {
 try {
 const data = await getContacts();
 setContacts(data);
 } catch {}
 }

 if (props.mode === "card") {
 const { deal } = props;
 return (
 <Link
 href={`/pipeline/${deal.id}`}
 className="block p-3 bg-white border border-ink-200 rounded-lg hover:border-ink-200 hover:shadow-sm transition-all"
 >
 <p className="text-sm font-medium text-ink-900 truncate">{deal.title}</p>
 <p className="text-xs text-ink-500 mt-0.5 truncate">{deal.contact?.businessName}</p>
 {deal.value && (
 <p className="text-xs font-semibold text-ink-700 mt-1">${deal.value.toLocaleString()}</p>
 )}
 {deal.closeDate && (
 <p className="text-xs text-ink-400 mt-0.5">
 Close {format(new Date(deal.closeDate), "MMM d")}
 </p>
 )}
 </Link>
 );
 }

 if (props.mode === "edit") {
 const { deal } = props;
 return (
 <>
 <div className="flex gap-2">
 {/* Quick stage change */}
 <select
 value={deal.stage}
 disabled={stageChanging}
 onChange={async (e) => {
 setStageChanging(true);
 await updateDeal(deal.id, { stage: e.target.value });
 router.refresh();
 setStageChanging(false);
 }}
 className="rounded-lg border border-ink-200 px-3 py-1.5 text-sm text-ink-700 focus:border-red-500 focus:outline-none bg-white "
 >
 {STAGES.map((s) => (
 <option key={s} value={s}>{s}</option>
 ))}
 </select>
 <button
 onClick={async () => {
 if (!confirm("Delete this deal?")) return;
 await deleteDeal(deal.id);
 router.push("/pipeline");
 router.refresh();
 }}
 className="px-3 py-1.5 rounded-lg border border-red-200 text-sm font-medium text-red-600 hover:bg-red-50 "
 >
 Delete
 </button>
 </div>
 </>
 );
 }

 // create-button mode
 return (
 <>
 <button
 onClick={() => { setShowForm(true); loadContacts(); }}
 className="inline-flex items-center gap-1.5 rounded-lg bg-red-500 px-3 py-1.5 text-sm font-medium text-white hover:bg-red-600 transition-colors"
 >
 <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
 <path strokeLinecap="round" strokeLinejoin="round" d="M12 4v16m8-8H4" />
 </svg>
 New Deal
 </button>

 {showForm && (
 <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 ">
 <div className="bg-white rounded-xl shadow-xl w-full max-w-md p-6 border border-ink-200 ">
 <h2 className="text-lg font-semibold text-ink-900 mb-4">New Deal</h2>
 <form
 onSubmit={async (e) => {
 e.preventDefault();
 const fd = new FormData(e.currentTarget);
 setLoading(true);
 try {
 const deal = await createDeal({
 title: fd.get("title") as string,
 contactId: fd.get("contactId") as string,
 value: fd.get("value") ? Number(fd.get("value")) : undefined,
 probability: fd.get("probability") ? Number(fd.get("probability")) : undefined,
 stage: (fd.get("stage") as string) || "PROSPECT",
 closeDate: fd.get("closeDate")
 ? new Date(fd.get("closeDate") as string).toISOString()
 : undefined,
 notes: fd.get("notes") as string || undefined,
 });
 setShowForm(false);
 router.refresh();
 router.push(`/pipeline/${deal.id}`);
 } catch (err: unknown) {
 alert(err instanceof Error ? err.message : "Failed to create deal");
 } finally {
 setLoading(false);
 }
 }}
 className="space-y-4"
 >
 <div>
 <label className="block text-sm font-medium text-ink-700 mb-1">Deal Title *</label>
 <input name="title" required autoFocus className={inputCls} />
 </div>
 <div>
 <label className="block text-sm font-medium text-ink-700 mb-1">Contact *</label>
 <select name="contactId" required className={inputCls}>
 <option value="">Select a contact…</option>
 {contacts.map((c) => (
 <option key={c.id} value={c.id}>{c.businessName} ({c.phone})</option>
 ))}
 </select>
 </div>
 <div className="grid grid-cols-2 gap-3">
 <div>
 <label className="block text-sm font-medium text-ink-700 mb-1">Value ($)</label>
 <input name="value" type="number" min="0" className={inputCls} />
 </div>
 <div>
 <label className="block text-sm font-medium text-ink-700 mb-1">Stage</label>
 <select name="stage" defaultValue="PROSPECT" className={inputCls}>
 {STAGES.map((s) => <option key={s} value={s}>{s}</option>)}
 </select>
 </div>
 </div>
 <div>
 <label className="block text-sm font-medium text-ink-700 mb-1">Close Date</label>
 <input name="closeDate" type="date" className={inputCls} />
 </div>
 <div>
 <label className="block text-sm font-medium text-ink-700 mb-1">Notes</label>
 <textarea name="notes" rows={2} className={`${inputCls} resize-none`} />
 </div>
 <div className="flex justify-end gap-2 pt-2">
 <button
 type="button"
 onClick={() => setShowForm(false)}
 className="px-4 py-2 text-sm text-ink-700 hover:text-ink-900 "
 >
 Cancel
 </button>
 <button
 type="submit"
 disabled={loading}
 className="px-4 py-2 rounded-lg bg-red-500 text-sm font-medium text-white hover:bg-red-600 disabled:opacity-50"
 >
 {loading ? "Creating…" : "Create Deal"}
 </button>
 </div>
 </form>
 </div>
 </div>
 )}
 </>
 );
}

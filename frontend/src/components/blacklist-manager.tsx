"use client";

import { useState } from "react";
import { useRouter, unstable_rethrow } from "next/navigation";
import { addToBlacklist, removeFromBlacklist } from "@/app/actions/blacklist";
import { format } from "date-fns";
import toast from "react-hot-toast";
import { Button } from "@/components/ui/button";

interface BlacklistEntry {
 id: string;
 phoneNumber: string;
 reason: string | null;
 createdAt: string;
}

const inputCls = "block w-full rounded-lg border border-ink-200 bg-white px-3 py-2.5 text-sm text-ink-900 placeholder:text-ink-400 focus:border-red-500 focus:outline-none focus:ring-1 focus:ring-red-500";

export function BlacklistManager({ initial, canRemove }: { initial: BlacklistEntry[]; canRemove: boolean }) {
 const [entries, setEntries] = useState<BlacklistEntry[]>(initial);
 const [phone, setPhone] = useState("");
 const [reason, setReason] = useState("");
 const [adding, setAdding] = useState(false);
 const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
 const router = useRouter();

 async function handleAdd(e: React.FormEvent) {
 e.preventDefault();
 if (!phone.trim()) return;
 setAdding(true);
 setMessage(null);
 try {
 const result = await addToBlacklist(phone.trim(), reason.trim() || undefined);
 if (result.explanation) {
 setMessage({ ok: false, text: result.explanation });
 return;
 }
 setEntries((prev) => [result, ...prev]);
 setMessage({ ok: true, text: `Number added to blacklist. It was read as ${result.readAs}.` });
 toast.success("Number added to blacklist.");
 setPhone("");
 setReason("");
 router.refresh();
 } catch (err: unknown) {
 unstable_rethrow(err);
 setMessage({ ok: false, text: "The number could not be added. Please try again." });
 } finally {
 setAdding(false);
 }
 }

 async function handleRemove(id: string, number: string) {
 try {
 await removeFromBlacklist(id);
 setEntries((prev) => prev.filter((e) => e.id !== id));
 toast.success(`${number} removed from blacklist.`);
 } catch (err) {
 unstable_rethrow(err);
 toast.error("Failed to remove entry.");
 }
 }

 return (
 <div className="space-y-5">
 {/* Add form */}
 <div className="bg-white border border-ink-200 rounded-xl p-6">
 <h2 className="text-sm font-semibold text-ink-900 mb-4">Add Number</h2>
 <form onSubmit={handleAdd} className="flex gap-3 items-end">
 <div className="flex-1">
 <label className="block text-xs font-medium text-ink-700 mb-1.5">
 Phone number
 </label>
 <input
 type="text"
 placeholder="+65 8823 0000"
 value={phone}
 onChange={(e) => setPhone(e.target.value)}
 required
 className={inputCls}
 />
 </div>
 <div className="flex-1">
 <label className="block text-xs font-medium text-ink-700 mb-1.5">
 Reason <span className="text-ink-400 font-normal">(optional)</span>
 </label>
 <input
 type="text"
 placeholder="e.g. Requested no contact"
 value={reason}
 onChange={(e) => setReason(e.target.value)}
 className={inputCls}
 />
 </div>
 <Button type="submit" disabled={adding}>
 {adding ? (
 <>
 <svg className="animate-spin h-3.5 w-3.5" fill="none" viewBox="0 0 24 24">
 <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
 <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
 </svg>
 Adding...
 </>
 ) : (
 <>
 <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
 <path strokeLinecap="round" strokeLinejoin="round" d="M12 4v16m8-8H4" />
 </svg>
 Add to Blacklist
 </>
 )}
 </Button>
 </form>
 {message && (
 <div
 role={message.ok ? "status" : "alert"}
 className={`mt-4 rounded-lg border px-4 py-3 text-sm ${
 message.ok
 ? "bg-emerald-50 border-emerald-200 text-emerald-700"
 : "bg-red-50 border-red-200 text-red-700"
 }`}
 >
 {message.text}
 </div>
 )}
 </div>

 {/* Table */}
 <div className="bg-white border border-ink-200 rounded-xl overflow-hidden">
 <table className="min-w-full divide-y divide-ink-100 ">
 <thead>
 <tr className="bg-ink-50 ">
 <th className="px-6 py-3 text-left text-xs font-semibold text-ink-500 uppercase tracking-wide">
 Phone Number
 </th>
 <th className="px-6 py-3 text-left text-xs font-semibold text-ink-500 uppercase tracking-wide">
 Reason
 </th>
 <th className="px-6 py-3 text-left text-xs font-semibold text-ink-500 uppercase tracking-wide">
 Date Added
 </th>
 <th className="px-6 py-3 text-right text-xs font-semibold text-ink-500 uppercase tracking-wide">
 Action
 </th>
 </tr>
 </thead>
 <tbody className="divide-y divide-ink-100 ">
 {entries.length === 0 ? (
 <tr>
 <td colSpan={4} className="px-6 py-14 text-center">
 <div className="flex flex-col items-center gap-2">
 <div className="w-10 h-10 rounded-full bg-ink-100 flex items-center justify-center">
 <svg className="w-5 h-5 text-ink-400 " fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.75}>
 <path strokeLinecap="round" strokeLinejoin="round" d="M18.364 18.364A9 9 0 005.636 5.636m12.728 12.728A9 9 0 015.636 5.636m12.728 12.728L5.636 5.636" />
 </svg>
 </div>
 <p className="text-sm font-medium text-ink-500 ">No numbers blacklisted</p>
 <p className="text-xs text-ink-400 ">Numbers you block will appear here.</p>
 </div>
 </td>
 </tr>
 ) : (
 entries.map((entry) => (
 <tr key={entry.id} className="hover:bg-ink-50 transition-colors">
 <td className="px-6 py-4 text-sm font-mono text-ink-900 ">
 {entry.phoneNumber}
 </td>
 <td className="px-6 py-4 text-sm text-ink-500 ">
 {entry.reason || <span className="text-ink-300 ">—</span>}
 </td>
 <td className="px-6 py-4 text-sm text-ink-400 ">
 {format(new Date(entry.createdAt), "MMM d, yyyy")}
 </td>
 <td className="px-6 py-4 text-right">
 {canRemove ? (
 <Button
 onClick={() => handleRemove(entry.id, entry.phoneNumber)}
 variant="destructive"
 size="sm"
 >
 Remove
 </Button>
 ) : (
 <span className="text-xs text-ink-500">Only an admin can remove it</span>
 )}
 </td>
 </tr>
 ))
 )}
 </tbody>
 </table>
 </div>
 </div>
 );
}

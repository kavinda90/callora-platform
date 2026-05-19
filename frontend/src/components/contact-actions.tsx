"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { createContact, updateContact, deleteContact } from "@/app/actions/contacts";

interface ContactActionsProps {
 mode: "create" | "edit";
 contact?: {
 id: string;
 businessName: string;
 phone: string;
 address?: string;
 email?: string;
 };
}

const inputCls = "w-full rounded-lg border border-ink-200 bg-white px-3 py-2 text-sm text-ink-900 placeholder:text-ink-400 focus:border-red-500 focus:outline-none focus:ring-1 focus:ring-red-500";

export function ContactActions({ mode, contact }: ContactActionsProps) {
 const [open, setOpen] = useState(false);
 const [loading, setLoading] = useState(false);
 const [error, setError] = useState("");
 const router = useRouter();

 async function handleSubmit(e: React.FormEvent<HTMLFormElement>) {
 e.preventDefault();
 setLoading(true);
 setError("");
 const fd = new FormData(e.currentTarget);
 const data = {
 businessName: fd.get("businessName") as string,
 phone: fd.get("phone") as string,
 address: fd.get("address") as string || undefined,
 email: fd.get("email") as string || undefined,
 };

 try {
 if (mode === "create") {
 await createContact(data);
 router.refresh();
 } else if (contact) {
 await updateContact(contact.id, data);
 router.refresh();
 }
 setOpen(false);
 } catch (err: unknown) {
 setError(err instanceof Error ? err.message : "Something went wrong");
 } finally {
 setLoading(false);
 }
 }

 async function handleDelete() {
 if (!contact) return;
 if (!confirm(`Delete ${contact.businessName}? This cannot be undone.`)) return;
 setLoading(true);
 try {
 await deleteContact(contact.id);
 router.push("/contacts");
 router.refresh();
 } catch (err: unknown) {
 setError(err instanceof Error ? err.message : "Failed to delete");
 setLoading(false);
 }
 }

 return (
 <>
 <div className="flex items-center gap-2">
 {mode === "create" ? (
 <button
 onClick={() => setOpen(true)}
 className="inline-flex items-center gap-1.5 rounded-lg bg-red-500 px-3 py-1.5 text-sm font-medium text-white hover:bg-red-600 transition-colors"
 >
 <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
 <path strokeLinecap="round" strokeLinejoin="round" d="M12 4v16m8-8H4" />
 </svg>
 Add Contact
 </button>
 ) : (
 <>
 <button
 onClick={() => setOpen(true)}
 className="inline-flex items-center gap-1.5 rounded-lg border border-ink-200 px-3 py-1.5 text-sm font-medium text-ink-700 hover:bg-ink-50 transition-colors"
 >
 Edit
 </button>
 <button
 onClick={handleDelete}
 disabled={loading}
 className="inline-flex items-center gap-1.5 rounded-lg border border-red-200 px-3 py-1.5 text-sm font-medium text-red-600 hover:bg-red-50 transition-colors disabled:opacity-50"
 >
 Delete
 </button>
 </>
 )}
 </div>

 {/* Modal */}
 {open && (
 <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 ">
 <div className="bg-white border border-ink-200 rounded-xl shadow-xl w-full max-w-md p-6">
 <h2 className="text-lg font-semibold text-ink-900 mb-4">
 {mode === "create" ? "Add Contact" : "Edit Contact"}
 </h2>
 <form onSubmit={handleSubmit} className="space-y-4">
 <div>
 <label className="block text-sm font-medium text-ink-700 mb-1">Business Name *</label>
 <input name="businessName" defaultValue={contact?.businessName} required className={inputCls} />
 </div>
 <div>
 <label className="block text-sm font-medium text-ink-700 mb-1">
 Phone *{mode === "create" && " (used for deduplication)"}
 </label>
 <input
 name="phone"
 defaultValue={contact?.phone}
 required={mode === "create"}
 readOnly={mode === "edit"}
 className={`${inputCls} read-only:bg-ink-50 read-only:text-ink-500`}
 />
 </div>
 <div>
 <label className="block text-sm font-medium text-ink-700 mb-1">Email</label>
 <input name="email" type="email" defaultValue={contact?.email} className={inputCls} />
 </div>
 <div>
 <label className="block text-sm font-medium text-ink-700 mb-1">Address</label>
 <input name="address" defaultValue={contact?.address} className={inputCls} />
 </div>
 {error && <p className="text-sm text-red-600 ">{error}</p>}
 <div className="flex justify-end gap-2 pt-2">
 <button
 type="button"
 onClick={() => setOpen(false)}
 className="px-4 py-2 text-sm text-ink-700 hover:text-ink-900 "
 >
 Cancel
 </button>
 <button
 type="submit"
 disabled={loading}
 className="px-4 py-2 rounded-lg bg-red-500 text-sm font-medium text-white hover:bg-red-600 disabled:opacity-50"
 >
 {loading ? "Saving…" : "Save"}
 </button>
 </div>
 </form>
 </div>
 </div>
 )}
 </>
 );
}

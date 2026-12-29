"use client";

import { useState } from "react";
import { unstable_rethrow, useRouter } from "next/navigation";
import { createContact, updateContact, deleteContact } from "@/app/actions/contacts";
import { Button } from "@/components/ui/button";

interface ContactActionsProps {
 mode: "create" | "edit";
 contact?: {
 id: string;
 businessName: string;
 phone: string;
 address?: string | null;
 email?: string | null;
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
 address: fd.get("address") as string,
 email: fd.get("email") as string,
 };

 try {
 // Only what was changed: an old address that is refused today doesn't stop a new name.
 const changed: { businessName?: string; address?: string; email?: string } = {};
 for (const key of ["businessName", "address", "email"] as const) {
 if (data[key] !== (contact?.[key] ?? "")) changed[key] = data[key];
 }
 const result = contact ? await updateContact(contact.id, changed) : await createContact(data);
 if (result.explanation) return setError(result.explanation);
 router.refresh();
 setOpen(false);
 } catch (err: unknown) {
 unstable_rethrow(err);
 setError("It couldn't be saved. Please try again.");
 } finally {
 setLoading(false);
 }
 }

 async function handleDelete() {
 if (!contact) return;
 if (!confirm(`Delete ${contact.businessName}? Its calls, notes and tasks stay, but no longer belong to a contact. The email address stays on your email lists and in your sequences. This cannot be undone.`)) return;
 setLoading(true);
 setError("");
 try {
 const result = await deleteContact(contact.id);
 if (result.explanation) {
 setError(result.explanation);
 setLoading(false);
 return;
 }
 router.push("/contacts");
 router.refresh();
 } catch (err: unknown) {
 unstable_rethrow(err);
 setError("It couldn't be deleted. Please try again.");
 setLoading(false);
 }
 }

 return (
 <>
 <div className="flex items-center gap-2">
 {mode === "create" ? (
 <Button onClick={() => { setError(""); setOpen(true); }}>
 <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
 <path strokeLinecap="round" strokeLinejoin="round" d="M12 4v16m8-8H4" />
 </svg>
 Add Contact
 </Button>
 ) : (
 <>
 <Button onClick={() => { setError(""); setOpen(true); }} variant="outline">
 Edit
 </Button>
 <Button
 onClick={handleDelete}
 disabled={loading}
 variant="destructive"
 >
 Delete
 </Button>
 </>
 )}
 </div>
 {error && !open && <p role="alert" className="mt-2 text-sm text-red-600">{error}</p>}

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
 Phone{mode === "create" ? " *" : " (can't be changed)"}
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
 <input name="email" type="email" defaultValue={contact?.email ?? ""} className={inputCls} />
 </div>
 <div>
 <label className="block text-sm font-medium text-ink-700 mb-1">Address</label>
 <input name="address" defaultValue={contact?.address ?? ""} className={inputCls} />
 </div>
 {error && <p role="alert" className="text-sm text-red-600 ">{error}</p>}
 <div className="flex justify-end gap-2 pt-2">
 <Button
 type="button"
 onClick={() => setOpen(false)}
 variant="ghost"
 >
 Cancel
 </Button>
 <Button type="submit" disabled={loading}>
 {loading ? "Saving…" : "Save"}
 </Button>
 </div>
 </form>
 </div>
 </div>
 )}
 </>
 );
}

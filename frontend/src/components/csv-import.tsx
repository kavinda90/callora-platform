"use client";

import { useRef, useState } from "react";
import Papa from "papaparse";
import { importLeads } from "@/app/actions/campaign";
import { useRouter } from "next/navigation";
import toast from "react-hot-toast";

const PHONE_COLUMN_VARIANTS = [
 "phone",
 "number",
 "mobile",
 "tel",
 "phone number",
 "mobile number",
];
const NAME_COLUMN_VARIANTS = [
 "name",
 "business name",
 "company",
 "company name",
 "business",
];

interface ParsedLead {
 phone: string;
 name: string;
}

function normalizePhone(raw: string): string {
 let digits = raw.toString().replace(/[^\d+]/g, "");
 if (digits.startsWith("+1")) digits = digits.slice(2);
 else if (digits.startsWith("1") && digits.length === 11) digits = digits.slice(1);
 return digits;
}

export function CsvImport({ campaignId }: { campaignId: string }) {
 const [open, setOpen] = useState(false);
 const [preview, setPreview] = useState<ParsedLead[]>([]);
 const [error, setError] = useState<string | null>(null);
 const [loading, setLoading] = useState(false);
 const [success, setSuccess] = useState<string | null>(null);
 const fileRef = useRef<HTMLInputElement>(null);
 const router = useRouter();

 function parseCSV(text: string): ParsedLead[] {
 const result = Papa.parse<Record<string, string>>(text, {
 header: true,
 skipEmptyLines: true,
 transformHeader: (h: string) => h.trim().toLowerCase(),
 });

 const headers = result.meta.fields ?? [];
 const hasPhoneColumn = headers.some((h) => PHONE_COLUMN_VARIANTS.includes(h));
 const hasNameColumn = headers.some((h) => NAME_COLUMN_VARIANTS.includes(h));
 if (!hasPhoneColumn) {
 throw new Error(
 `Missing phone column. Expected one of: ${PHONE_COLUMN_VARIANTS.join(", ")}.`
 );
 }
 if (!hasNameColumn) {
 throw new Error(
 `Missing name column. Expected one of: ${NAME_COLUMN_VARIANTS.join(", ")}.`
 );
 }

 return (result.data as Record<string, string>[])
 .map((row) => {
 const rawPhone =
 row.phone ??
 row.number ??
 row.mobile ??
 row.tel ??
 row["phone number"] ??
 row["mobile number"] ??
 "";
 const rawName =
 row.name ??
 row["business name"] ??
 row.company ??
 row["company name"] ??
 row.business ??
 "";
 return {
 phone: normalizePhone(rawPhone),
 name: (rawName || "").trim(),
 };
 })
 .filter((lead) => lead.phone.length >= 7 && lead.name.length > 0);
 }

 function onFileChange(e: React.ChangeEvent<HTMLInputElement>) {
 setError(null);
 setPreview([]);
 setSuccess(null);
 const file = e.target.files?.[0];
 if (!file) return;
 const reader = new FileReader();
 reader.onload = (ev) => {
 try {
 const leads = parseCSV(ev.target?.result as string);
 if (leads.length === 0) throw new Error("No valid rows found. Each row needs a name and a phone of at least 7 digits.");
 setPreview(leads);
 } catch (err: unknown) {
 setError(err instanceof Error ? err.message : "Failed to parse CSV");
 }
 };
 reader.readAsText(file);
 }

 async function onImport() {
 if (preview.length === 0) return;
 setLoading(true);
 setError(null);
 try {
 const result = await importLeads(campaignId, preview);
 if (result?.error) throw new Error(result.error);
 setSuccess(`${result.count} lead(s) imported.`);
 toast.success(`${result.count} leads imported.`);
 setPreview([]);
 if (fileRef.current) fileRef.current.value = "";
 router.refresh();
 } catch (err: unknown) {
 setError(err instanceof Error ? err.message : "Import failed");
 } finally {
 setLoading(false);
 }
 }

 function onClose() {
 setOpen(false);
 setPreview([]);
 setError(null);
 setSuccess(null);
 if (fileRef.current) fileRef.current.value = "";
 }

 return (
 <>
 <button
 onClick={() => setOpen(true)}
 className="inline-flex items-center gap-1.5 rounded-lg border border-ink-200 bg-white px-4 py-2 text-sm font-medium text-ink-700 hover:bg-ink-50 transition-colors"
 >
 <svg className="w-4 h-4 text-ink-500 " fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.75}>
 <path strokeLinecap="round" strokeLinejoin="round" d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-8l-4-4m0 0L8 8m4-4v12" />
 </svg>
 Upload CSV
 </button>

 {open && (
 <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 backdrop-blur-sm p-4">
 <div className="bg-white rounded-xl shadow-lg border border-ink-200 w-full max-w-2xl overflow-hidden">
 {/* Header */}
 <div className="flex items-center justify-between px-6 py-4 border-b border-ink-100 ">
 <h2 className="text-base font-semibold text-ink-900 ">Import Leads from CSV</h2>
 <button
 onClick={onClose}
 className="text-ink-400 hover:text-ink-700 transition-colors p-1 rounded"
 >
 <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
 <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
 </svg>
 </button>
 </div>

 <div className="px-6 py-5 space-y-4">
 {/* Format hint */}
 <div className="rounded-lg bg-ink-50 border border-ink-200 p-3">
 <p className="text-xs font-semibold text-ink-700 mb-1">Expected columns</p>
 <p className="text-xs text-ink-500 ">
 <strong className="text-ink-700 ">Name</strong> column: any of{" "}
 <code>{NAME_COLUMN_VARIANTS.join(", ")}</code>
 </p>
 <p className="text-xs text-ink-500 mt-1">
 <strong className="text-ink-700 ">Phone</strong> column: any of{" "}
 <code>{PHONE_COLUMN_VARIANTS.join(", ")}</code>
 </p>
 <p className="text-xs text-ink-400 mt-1">
 Phone numbers are normalized automatically (e.g. <code>+1 (416) 555-0100</code> and <code>4165550100</code> are treated as the same).
 </p>
 </div>

 {/* File input */}
 <div>
 <label className="block text-sm font-medium text-ink-700 mb-1.5">
 Select file
 </label>
 <div className="rounded-lg border border-dashed border-ink-200 bg-ink-50 p-4">
 <input
 ref={fileRef}
 type="file"
 accept=".csv,text/csv"
 onChange={onFileChange}
 className="block w-full text-sm text-ink-500 file:mr-3 file:py-1.5 file:px-3 file:rounded-md file:border file:border-ink-200 file:text-xs file:font-medium file:bg-white file:text-ink-700 hover:file:bg-ink-50 cursor-pointer"
 />
 </div>
 </div>

 {/* Error */}
 {error && (
 <div className="rounded-lg bg-red-50 border border-red-200 px-4 py-3 text-sm text-red-700 ">
 {error}
 </div>
 )}

 {/* Success */}
 {success && (
 <div className="rounded-lg bg-emerald-50 border border-emerald-200 px-4 py-3 text-sm text-emerald-700 ">
 {success}
 </div>
 )}

 {/* Preview */}
 {preview.length > 0 && (
 <div>
 <p className="text-sm font-medium text-ink-700 mb-2">
 {preview.length} leads ready to import
 </p>
 <div className="overflow-auto max-h-52 rounded-lg border border-ink-200 ">
 <table className="min-w-full text-xs">
 <thead className="bg-ink-50 sticky top-0 border-b border-ink-200 ">
 <tr>
 <th className="px-3 py-2 text-left font-semibold text-ink-500 ">Name</th>
 <th className="px-3 py-2 text-left font-semibold text-ink-500 ">Phone</th>
 </tr>
 </thead>
 <tbody className="divide-y divide-ink-100 ">
 {preview.map((row, i) => (
 <tr key={i} className="hover:bg-ink-50 ">
 <td className="px-3 py-2 text-ink-900 ">{row.name}</td>
 <td className="px-3 py-2 text-ink-500 font-mono">{row.phone}</td>
 </tr>
 ))}
 </tbody>
 </table>
 </div>
 </div>
 )}
 </div>

 {/* Footer */}
 <div className="flex justify-end gap-2 px-6 py-4 border-t border-ink-100 bg-ink-50 ">
 <button
 onClick={onClose}
 className="px-4 py-2 text-sm font-medium text-ink-700 hover:text-ink-900 transition-colors"
 >
 Cancel
 </button>
 <button
 onClick={onImport}
 disabled={preview.length === 0 || loading}
 className="inline-flex items-center gap-2 px-5 py-2 text-sm font-medium bg-red-500 text-white rounded-lg hover:bg-red-600 disabled:opacity-50 transition-colors"
 >
 {loading ? (
 <>
 <svg className="animate-spin h-4 w-4" fill="none" viewBox="0 0 24 24">
 <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
 <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
 </svg>
 Importing...
 </>
 ) : (
 `Import ${preview.length > 0 ? preview.length : ""} Leads`
 )}
 </button>
 </div>
 </div>
 </div>
 )}
 </>
 );
}

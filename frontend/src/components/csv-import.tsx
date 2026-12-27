"use client";

import { useRef, useState } from "react";
import Papa from "papaparse";
import { importLeads } from "@/app/actions/campaign";
import { useRouter, unstable_rethrow } from "next/navigation";
import toast from "react-hot-toast";
import { Button } from "@/components/ui/button";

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
 /** The row as a spreadsheet numbers it: the header is row 1. */
 row: number;
 phone: string;
 name: string;
}

interface RefusedRow {
 row: number;
 reason: string;
}

interface ImportOutcome {
 saved: number;
 alreadyThere: number;
 notSaved: RefusedRow[];
 /** Refused rows the API counted but did not list. */
 unlisted: number;
}

/**
* The phone text goes to the server exactly as it is in the file: stripping it
* here could turn an extension into a number that looks valid (CAL-097).
*/
function parseCSV(text: string): { leads: ParsedLead[]; leftOut: RefusedRow[] } {
 // Empty lines are kept so that row numbers match the file. Papa can't detect
 // the delimiter with them in, so that is a pass of its own.
 const { delimiter } = Papa.parse<string[]>(text, { preview: 10, skipEmptyLines: "greedy" }).meta;
 const records = Papa.parse<string[]>(text, { delimiter, skipEmptyLines: false }).data;
 const isBlank = (cells: string[]) => cells.every((cell) => !cell.trim());
 const headerAt = records.findIndex((cells) => !isBlank(cells));
 const headers = (records[headerAt] ?? []).map((h) => h.trim().toLowerCase());

 const column = (variants: string[]) =>
  variants.map((v) => headers.indexOf(v)).find((i) => i >= 0) ?? -1;
 const phoneColumn = column(PHONE_COLUMN_VARIANTS);
 const nameColumn = column(NAME_COLUMN_VARIANTS);
 if (phoneColumn < 0) {
  throw new Error(
   `Missing phone column. Expected one of: ${PHONE_COLUMN_VARIANTS.join(", ")}.`
  );
 }
 if (nameColumn < 0) {
  throw new Error(
   `Missing name column. Expected one of: ${NAME_COLUMN_VARIANTS.join(", ")}.`
  );
 }

 const leads: ParsedLead[] = [];
 const leftOut: RefusedRow[] = [];
 records.forEach((cells, index) => {
  if (index <= headerAt || isBlank(cells)) return;
  const row = index + 1;
  const name = (cells[nameColumn] ?? "").trim();
  if (!name) leftOut.push({ row, reason: "No name." });
  else leads.push({ row, name, phone: cells[phoneColumn] ?? "" });
 });
 return { leads, leftOut };
}

export function CsvImport({ campaignId }: { campaignId: string }) {
 const [open, setOpen] = useState(false);
 const [preview, setPreview] = useState<ParsedLead[]>([]);
 const [leftOut, setLeftOut] = useState<RefusedRow[]>([]);
 const [error, setError] = useState<string | null>(null);
 const [loading, setLoading] = useState(false);
 const [outcome, setOutcome] = useState<ImportOutcome | null>(null);
 const fileRef = useRef<HTMLInputElement>(null);
 const router = useRouter();

 function onFileChange(e: React.ChangeEvent<HTMLInputElement>) {
 setError(null);
 setPreview([]);
 setLeftOut([]);
 setOutcome(null);
 const file = e.target.files?.[0];
 if (!file) return;
 const reader = new FileReader();
 reader.onload = (ev) => {
 try {
 const parsed = parseCSV(ev.target?.result as string);
 if (parsed.leads.length === 0) throw new Error("No rows to import. Each row needs a name and a phone number.");
 setPreview(parsed.leads);
 setLeftOut(parsed.leftOut);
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
 const result = await importLeads(
 campaignId,
 preview.map(({ name, phone }) => ({ name, phone }))
 );
 if (result.explanation) {
 setError(result.explanation);
 return;
 }
 const refused: RefusedRow[] = result.refused ?? [];
 const refusedCount: number = result.refusedCount ?? 0;
 // The API counts rows from 1 in what was sent.
 const notSaved = refused
 .map(({ row, reason }) => ({ row: preview[row - 1].row, reason }))
 .concat(leftOut)
 .sort((a, b) => a.row - b.row);
 setOutcome({
 saved: result.count,
 alreadyThere: preview.length - refusedCount - result.count,
 notSaved,
 unlisted: refusedCount - refused.length,
 });
 if (result.count > 0) {
 toast.success(
 `${result.count} lead(s) imported.` +
 (result.running
 ? " This campaign is still calling its other leads. Press Start again when it has finished to call the new ones."
 : " New leads are called the next time you press Start.")
 );
 }
 setPreview([]);
 setLeftOut([]);
 if (fileRef.current) fileRef.current.value = "";
 router.refresh();
 } catch (err: unknown) {
 unstable_rethrow(err);
 setError("Import failed. Please try again.");
 } finally {
 setLoading(false);
 }
 }

 function onClose() {
 setOpen(false);
 setPreview([]);
 setLeftOut([]);
 setError(null);
 setOutcome(null);
 if (fileRef.current) fileRef.current.value = "";
 }

 return (
 <>
 <Button onClick={() => setOpen(true)} variant="outline">
 <svg className="w-4 h-4 text-ink-500 " fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.75}>
 <path strokeLinecap="round" strokeLinejoin="round" d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-8l-4-4m0 0L8 8m4-4v12" />
 </svg>
 Upload CSV
 </Button>

 {open && (
 <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 backdrop-blur-sm p-4">
 <div className="bg-white rounded-xl shadow-lg border border-ink-200 w-full max-w-2xl overflow-hidden">
 {/* Header */}
 <div className="flex items-center justify-between px-6 py-4 border-b border-ink-100 ">
 <h2 className="text-base font-semibold text-ink-900 ">Import Leads from CSV</h2>
 <Button
 onClick={onClose}
 variant="ghost"
 size="icon"
 aria-label="Close"
 >
 <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
 <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
 </svg>
 </Button>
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
 US and Canadian numbers can be written with 10 digits (<code>416-555-0100</code>). Write others with + and the
 country code (<code>+44 20 7946 0958</code>). Numbers with an extension are not imported.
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

 {/* Result */}
 {outcome && (
 <div className="space-y-3" role="status">
 <div
 className={`rounded-lg border px-4 py-3 text-sm ${
 outcome.saved > 0
 ? "bg-emerald-50 border-emerald-200 text-emerald-700"
 : "bg-red-50 border-red-200 text-red-700"
 }`}
 >
 {outcome.saved > 0 ? `${outcome.saved} lead(s) imported.` : "No leads were imported."}
 {outcome.alreadyThere > 0 && ` ${outcome.alreadyThere} row(s) were already in this campaign.`}
 </div>
 {outcome.notSaved.length > 0 && (
 <div className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-700">
 <p className="font-medium">{outcome.notSaved.length + outcome.unlisted} row(s) not imported</p>
 <ul className="mt-2 max-h-40 space-y-1 overflow-y-auto text-xs">
 {outcome.notSaved.map(({ row, reason }) => (
 <li key={row}>
 <span className="font-semibold">Row {row}:</span> {reason}
 </li>
 ))}
 </ul>
 {outcome.unlisted > 0 && (
 <p className="mt-2 text-xs">
 {outcome.unlisted} more refused row(s) are not listed. Fix these and import the file again to see the rest.
 </p>
 )}
 </div>
 )}
 </div>
 )}

 {/* Preview */}
 {preview.length > 0 && (
 <div>
 <p className="text-sm font-medium text-ink-700 mb-2">
 {preview.length} leads ready to import
 {leftOut.length > 0 && `, ${leftOut.length} row(s) without a name will not be sent`}
 </p>
 <div className="overflow-auto max-h-52 rounded-lg border border-ink-200 ">
 <table className="min-w-full text-xs">
 <thead className="bg-ink-50 sticky top-0 border-b border-ink-200 ">
 <tr>
 <th className="px-3 py-2 text-left font-semibold text-ink-500 ">Row</th>
 <th className="px-3 py-2 text-left font-semibold text-ink-500 ">Name</th>
 <th className="px-3 py-2 text-left font-semibold text-ink-500 ">Phone</th>
 </tr>
 </thead>
 <tbody className="divide-y divide-ink-100 ">
 {preview.map((row) => (
 <tr key={row.row} className="hover:bg-ink-50 ">
 <td className="px-3 py-2 text-ink-400 ">{row.row}</td>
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
 <Button onClick={onClose} variant="ghost">
 Cancel
 </Button>
 <Button
 onClick={onImport}
 disabled={preview.length === 0 || loading}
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
 </Button>
 </div>
 </div>
 </div>
 )}
 </>
 );
}

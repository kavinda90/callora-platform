"use client";
import { useState, useTransition } from "react";
import { useRouter, unstable_rethrow } from "next/navigation";
import {
 launchOutreach,
 pauseOutreach,
 resumeOutreach,
 addOutreachRecipients,
} from "@/app/actions/outreach";
import { Button } from "@/components/ui/button";

export default function OutreachControls({
 sequenceId,
 status,
}: {
 sequenceId: string;
 status: string;
}) {
 const router = useRouter();
 const [pending, start] = useTransition();
 const [showAdd, setShowAdd] = useState(false);

 const fire = (fn: () => Promise<{ explanation?: string }>) =>
 start(async () => {
 try {
 const result = await fn();
 if (result.explanation) alert(result.explanation);
 router.refresh();
 } catch (err) {
 unstable_rethrow(err);
 alert((err as Error).message);
 }
 });

 return (
 <div className="space-y-2">
 <div className="flex gap-2">
 <Button onClick={() => setShowAdd((v) => !v)} variant="outline" size="sm">
 {showAdd ? "Cancel" : "Add Recipients"}
 </Button>
 {(status === "DRAFT" || status === "PAUSED") && (
 <Button
 onClick={() => fire(() => (status === "DRAFT" ? launchOutreach(sequenceId) : resumeOutreach(sequenceId)))}
 disabled={pending}
 size="sm"
 className="bg-emerald-600 hover:bg-emerald-700"
 >
 {status === "DRAFT" ? "Launch" : "Resume"}
 </Button>
 )}
 {status === "RUNNING" && (
 <Button
 onClick={() => fire(() => pauseOutreach(sequenceId))}
 disabled={pending}
 variant="outline"
 size="sm"
 >
 Pause
 </Button>
 )}
 </div>
 {showAdd && <RecipientForm sequenceId={sequenceId} onDone={() => { setShowAdd(false); router.refresh(); }} />}
 </div>
 );
}

type TypedLine = { line: number; text: string };
type RefusedLine = TypedLine & { reason: string };
type RecipientOutcome = {
 inserted: number;
 otherSkipped: number;
 unlisted: number;
 notSaved: RefusedLine[];
};

function RecipientForm({ sequenceId, onDone }: { sequenceId: string; onDone: () => void }) {
 const [text, setText] = useState("");
 const [submitting, setSubmitting] = useState(false);
 const [error, setError] = useState<string | null>(null);
 const [outcome, setOutcome] = useState<RecipientOutcome | null>(null);
 const router = useRouter();

 async function onSubmit(e: React.FormEvent) {
 e.preventDefault();
 setError(null);
 setOutcome(null);
 // Lines like: email,phone (either may be empty)
 const sent: TypedLine[] = [];
 const recipients: { email: string | null; phone: string | null }[] = [];
 const notSaved: RefusedLine[] = [];
 text.split(/\r?\n/).forEach((raw, index) => {
 const line = raw.trim();
 if (!line) return;
 const [emailPart, ...rest] = line.split(",");
 const email = emailPart.trim();
 // Everything after the first comma, so that ", ext 5" is not dropped (CAL-097).
 const phone = rest.join(",").replace(/[,\s]+$/, "").trim();
 const validEmail = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email.toLowerCase() : null;
 const typed = { line: index + 1, text: line };
 if (!validEmail && !phone) {
 notSaved.push({
 ...typed,
 reason: "No email address, and no phone number after a comma. For a phone number only, start the line with a comma.",
 });
 return;
 }
 sent.push(typed);
 recipients.push({ email: validEmail, phone: phone || null });
 });
 if (!recipients.length && !notSaved.length) {
 setError("No recipients entered.");
 return;
 }
 setSubmitting(true);
 try {
 let inserted = 0;
 let otherSkipped = 0;
 let unlisted = 0;
 if (recipients.length) {
 const result = await addOutreachRecipients(sequenceId, recipients);
 if (result.explanation) {
 setError(result.explanation);
 return;
 }
 const refused: { row: number; reason: string }[] = result.refused ?? [];
 // The API counts rows from 1 in what was sent.
 for (const { row, reason } of refused) notSaved.push({ ...sent[row - 1], reason });
 inserted = result.inserted;
 otherSkipped = result.skipped - (result.refusedCount ?? 0);
 unlisted = (result.refusedCount ?? 0) - refused.length;
 }
 if (!notSaved.length && !otherSkipped && !unlisted) {
 onDone();
 return;
 }
 notSaved.sort((a, b) => a.line - b.line);
 setOutcome({ inserted, otherSkipped, unlisted, notSaved });
 // Only the refused lines stay, so that adding again can't add the others twice.
 setText(notSaved.map((n) => n.text).join("\n"));
 router.refresh();
 } catch (err) {
 unstable_rethrow(err);
 setError("The recipients could not be added. Please try again.");
 } finally {
 setSubmitting(false);
 }
 }

 return (
 <form onSubmit={onSubmit} className="rounded-lg border border-zinc-200 p-3 max-w-2xl">
 <p className="text-xs text-zinc-500 mb-1">One per line: <code>email,phone</code> (either column may be blank).</p>
 <textarea value={text} onChange={(e) => setText(e.target.value)} rows={4} className="w-full rounded border border-zinc-300 bg-transparent p-2 text-sm font-mono" />
 {error && <div role="alert" className="text-xs text-red-500 mt-1">{error}</div>}
 {outcome && (
 <div
 role="status"
 className={`mt-2 rounded-lg border px-3 py-2 text-xs ${
 outcome.inserted > 0
 ? "border-amber-200 bg-amber-50 text-amber-700"
 : "border-red-200 bg-red-50 text-red-700"
 }`}
 >
 <p className="font-medium">
 {outcome.inserted > 0 ? `${outcome.inserted} recipient(s) added.` : "No recipients were added."}
 {outcome.otherSkipped > 0 &&
 ` ${outcome.otherSkipped} skipped: already in this sequence, or could not be saved.`}
 </p>
 {outcome.notSaved.length > 0 && (
 <ul className="mt-1 max-h-40 space-y-1 overflow-y-auto">
 {outcome.notSaved.map((n) => (
 <li key={n.line}>
 <span className="font-semibold">Line {n.line}</span> (<code>{n.text}</code>): {n.reason}
 </li>
 ))}
 </ul>
 )}
 {outcome.unlisted > 0 && (
 <p className="mt-1">
 {outcome.unlisted} more line(s) were refused and are not listed. Check your list and add them again.
 </p>
 )}
 </div>
 )}
 <Button type="submit" disabled={submitting} size="sm" className="mt-2">
 {submitting ? "Adding…" : "Add"}
 </Button>
 </form>
 );
}

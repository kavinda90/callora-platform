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

function RecipientForm({ sequenceId, onDone }: { sequenceId: string; onDone: () => void }) {
 const [text, setText] = useState("");
 const [submitting, setSubmitting] = useState(false);
 const [error, setError] = useState<string | null>(null);

 async function onSubmit(e: React.FormEvent) {
 e.preventDefault();
 setError(null);
 // Lines like: email,phone (either may be empty)
 const recipients = text
 .split(/\r?\n/)
 .map((l) => l.trim())
 .filter(Boolean)
 .map((l) => {
 const [emailPart, phonePart] = l.split(",").map((s) => s?.trim());
 return {
 email: emailPart && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(emailPart) ? emailPart.toLowerCase() : null,
 phone: phonePart && phonePart.length ? phonePart : null,
 };
 })
 .filter((r) => r.email || r.phone);
 if (!recipients.length) {
 setError("No valid recipients parsed.");
 return;
 }
 setSubmitting(true);
 try {
 await addOutreachRecipients(sequenceId, recipients);
 onDone();
 } catch (err) {
 setError((err as Error).message);
 } finally {
 setSubmitting(false);
 }
 }

 return (
 <form onSubmit={onSubmit} className="rounded-lg border border-zinc-200 p-3 max-w-2xl">
 <p className="text-xs text-zinc-500 mb-1">One per line: <code>email,phone</code> (either column may be blank).</p>
 <textarea value={text} onChange={(e) => setText(e.target.value)} rows={4} className="w-full rounded border border-zinc-300 bg-transparent p-2 text-sm font-mono" />
 {error && <div className="text-xs text-red-500 mt-1">{error}</div>}
 <Button type="submit" disabled={submitting} size="sm" className="mt-2">
 {submitting ? "Adding…" : "Add"}
 </Button>
 </form>
 );
}

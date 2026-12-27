"use client";
import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import {
 addColdStep,
 patchColdStep,
 deleteColdStep,
 lintColdEmailPreview,
} from "@/app/actions/cold-email";
import { Button } from "@/components/ui/button";
import { EDIT_NOTE, OLD_PLAIN_TEXT } from "@/lib/stepText";

interface Step {
 id: string;
 order: number;
 waitDays: number;
 subjectTemplate: string;
 bodyTemplate: string;
 useAiOpener: boolean;
 threadWithPrev: boolean;
}

export default function StepsEditor({
 sequenceId,
 steps,
 status,
}: {
 sequenceId: string;
 steps: Step[];
 status: string;
}) {
 const router = useRouter();
 const [adding, setAdding] = useState(false);
 const [editing, setEditing] = useState<string | null>(null);
 const locked = status === "RUNNING" || status === "COMPLETED";
 const [pending, start] = useTransition();
 const [refusal, setRefusal] = useState<string | null>(null);

 return (
 <div className="space-y-3">
 {refusal && <div className="text-sm text-red-500">{refusal}</div>}
 {steps.length === 0 && (
 <div className="text-sm text-zinc-500">No steps yet — add one to define what gets sent.</div>
 )}
 {status === "RUNNING" && (
 <div className="text-sm text-zinc-500">Pause the sequence to change its steps.</div>
 )}
 {steps.map((s) => editing === s.id && !locked ? (
 <StepForm
 key={s.id}
 sequenceId={sequenceId}
 step={s}
 isFirstStep={s.id === steps[0].id}
 onDone={() => {
 setEditing(null);
 router.refresh();
 }}
 />
 ) : (
 <div
 key={s.id}
 className="rounded-lg border border-zinc-200 p-3 text-sm"
 >
 <div className="flex items-center justify-between">
 <div className="font-medium">
 Step {s.order} {s.useAiOpener && <span className="text-xs px-1.5 py-0.5 rounded bg-red-500/10 text-red-400 ml-2">AI opener</span>}
 </div>
 {!locked && (
 <div className="flex gap-3">
 <Button onClick={() => setEditing(s.id)} disabled={pending} variant="link" size="sm" className="h-auto p-0">
 Edit
 </Button>
 <Button
 onClick={() =>
 start(async () => {
 if (!confirm("Delete this step?")) return;
 const res = await deleteColdStep(sequenceId, s.id);
 setRefusal(res?.explanation ?? null);
 router.refresh();
 })
 }
 disabled={pending}
 variant="link"
 size="sm"
 className="h-auto p-0 text-red-500"
 >
 Delete
 </Button>
 </div>
 )}
 </div>
 <div className="text-xs text-zinc-500 mt-1">
 Wait {s.waitDays}d · Subject: <span className="font-mono">{s.subjectTemplate}</span>
 </div>
 <pre className="text-xs mt-2 p-2 rounded bg-zinc-50 max-h-32 overflow-auto whitespace-pre-wrap">
 {s.bodyTemplate}
 </pre>
 </div>
 ))}
 {locked ? null : !adding ? (
 <Button
 onClick={() => setAdding(true)}
 variant="outline"
 size="sm"
 >
 + Add Step
 </Button>
 ) : (
 <StepForm
 sequenceId={sequenceId}
 isFirstStep={steps.length === 0}
 onDone={() => {
 setAdding(false);
 router.refresh();
 }}
 />
 )}
 </div>
 );
}

/** Adds a step, or changes `step`. */
function StepForm({
 sequenceId,
 step,
 isFirstStep,
 onDone,
}: {
 sequenceId: string;
 step?: Step;
 isFirstStep: boolean;
 onDone: () => void;
}) {
 const [waitDays, setWaitDays] = useState(step?.waitDays ?? (isFirstStep ? 0 : 3));
 const [subject, setSubject] = useState(step?.subjectTemplate ?? "");
 const [body, setBody] = useState(step?.bodyTemplate ?? "");
 const [useAi, setUseAi] = useState(step?.useAiOpener ?? false);
 const [submitting, setSubmitting] = useState(false);
 const [lint, setLint] = useState<{ score: number; shouldBlock: boolean; issues: { code: string; message: string }[] } | null>(null);
 const [error, setError] = useState<string | null>(null);

 async function runLint() {
 if (!subject || !body) return;
 try {
 const r = await lintColdEmailPreview({ subject, html: body, isFirstStep });
 setLint(r);
 } catch (err) {
 setLint(null);
 setError((err as Error).message);
 }
 }

 async function onSubmit(e: React.FormEvent) {
 e.preventDefault();
 setError(null);
 setSubmitting(true);
 try {
 const input = { waitDays, subjectTemplate: subject, bodyTemplate: body, useAiOpener: useAi };
 const res = step
 ? await patchColdStep(sequenceId, step.id, { ...input, ...(body !== step.bodyTemplate && OLD_PLAIN_TEXT) })
 : await addColdStep(sequenceId, input);
 if (res?.explanation) setError(res.explanation);
 else onDone();
 } catch (err) {
 setError((err as Error).message);
 } finally {
 setSubmitting(false);
 }
 }

 return (
 <form onSubmit={onSubmit} className="rounded-lg border border-zinc-200 p-4 space-y-3 max-w-2xl">
 <div className="grid grid-cols-3 gap-3">
 <label className="block text-sm">
 <span>Wait days</span>
 <input type="number" min={0} max={60} value={waitDays} onChange={(e) => setWaitDays(Number(e.target.value))} className="mt-1 block w-full rounded border border-zinc-300 bg-transparent px-2 py-1" />
 </label>
 <label className="col-span-2 block text-sm">
 <span>Subject template</span>
 <input value={subject} onChange={(e) => setSubject(e.target.value)} required placeholder="quick question about {{businessName}}" className="mt-1 block w-full rounded border border-zinc-300 bg-transparent px-2 py-1 font-mono" />
 </label>
 </div>
 <label className="block text-sm">
 <span>Body (HTML, supports {`{{firstName}}`}, {`{{businessName}}`}{useAi && ", {{aiOpener}}"})</span>
 <textarea
 value={body}
 onChange={(e) => setBody(e.target.value)}
 required
 rows={8}
 className="mt-1 block w-full rounded border border-zinc-300 bg-transparent px-2 py-1 font-mono text-xs"
 />
 </label>
 <label className="flex items-center gap-2 text-sm">
 <input type="checkbox" checked={useAi} onChange={(e) => setUseAi(e.target.checked)} />
 Use AI opener (Gemini-generated, cached per recipient)
 </label>
 <div className="flex gap-2">
 <Button type="button" onClick={runLint} variant="outline" size="sm">
 Run spam lint
 </Button>
 {lint && (
 <span className={`text-xs px-2 py-1 rounded ${lint.shouldBlock ? "bg-red-500/10 text-red-400" : lint.score > 30 ? "bg-amber-500/10 text-amber-400" : "bg-emerald-500/10 text-emerald-400"}`}>
 Score {lint.score}/100 {lint.shouldBlock && "(BLOCKED)"}
 </span>
 )}
 </div>
 {lint && lint.issues.length > 0 && (
 <ul className="text-xs text-zinc-500 list-disc pl-5">
 {lint.issues.map((i, idx) => <li key={idx}>{i.message}</li>)}
 </ul>
 )}
 {step && <p className="text-xs text-zinc-500">{EDIT_NOTE}</p>}
 {error && <div className="text-xs text-red-500">{error}</div>}
 <div className="flex gap-2">
 <Button type="submit" disabled={submitting} size="sm">
 {submitting ? "Saving…" : step ? "Save" : "Add Step"}
 </Button>
 <Button type="button" onClick={onDone} variant="outline" size="sm">
 Cancel
 </Button>
 </div>
 </form>
 );
}

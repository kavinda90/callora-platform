"use client";
import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import {
 addOutreachStep,
 patchOutreachStep,
 deleteOutreachStep,
} from "@/app/actions/outreach";
import { Button } from "@/components/ui/button";
import { EDIT_NOTE, OLD_PLAIN_TEXT } from "@/lib/stepText";

interface Step {
 id: string;
 order: number;
 kind: "EMAIL" | "CALL" | "WAIT";
 waitDays: number;
 subjectTemplate: string | null;
 bodyTemplate: string | null;
 callPrompt: string | null;
 callMaxDurationSec: number;
 useAiOpener: boolean;
}

const KIND_TONE: Record<string, string> = {
 EMAIL: "bg-red-500/10 text-red-400",
 CALL: "bg-emerald-500/10 text-emerald-400",
 WAIT: "bg-zinc-500/10 text-zinc-400",
};

export default function OutreachBuilder({
 sequenceId,
 steps,
 status,
}: {
 sequenceId: string;
 steps: Step[];
 status: string;
}) {
 const router = useRouter();
 const [pending, start] = useTransition();
 const [adding, setAdding] = useState(false);
 const [editing, setEditing] = useState<string | null>(null);
 const locked = status === "RUNNING" || status === "COMPLETED";

 return (
 <div className="space-y-3">
 <h2 className="text-sm font-semibold">Steps</h2>
 {steps.length === 0 && <div className="text-sm text-zinc-500">No steps yet.</div>}
 {status === "RUNNING" && <div className="text-sm text-zinc-500">Pause the sequence to change its steps.</div>}
 {steps.map((s) => editing === s.id && !locked ? (
 <StepForm key={s.id} sequenceId={sequenceId} step={s} isFirst={false} onDone={() => { setEditing(null); router.refresh(); }} />
 ) : (
 <div key={s.id} className="rounded-lg border border-zinc-200 p-3 text-sm">
 <div className="flex items-center justify-between">
 <div>
 <span className={`text-xs px-2 py-0.5 rounded ${KIND_TONE[s.kind]}`}>{s.kind}</span>
 <span className="ml-2 font-medium">Step {s.order}</span>
 <span className="ml-2 text-zinc-500">wait {s.waitDays}d</span>
 </div>
 {!locked && (
 <div className="flex gap-3">
 <Button onClick={() => setEditing(s.id)} disabled={pending} variant="link" size="sm" className="h-auto p-0">
 Edit
 </Button>
 <Button
 onClick={() => start(async () => {
 if (!confirm("Delete this step?")) return;
 await deleteOutreachStep(sequenceId, s.id);
 router.refresh();
 })}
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
 {s.kind === "EMAIL" && (
 <div className="text-xs text-zinc-500 mt-2">
 Subject: <span className="font-mono">{s.subjectTemplate}</span>
 {s.useAiOpener && <span className="ml-2 text-red-400">[AI opener]</span>}
 </div>
 )}
 {s.kind === "CALL" && (
 <div className="text-xs text-zinc-500 mt-2">
 Prompt: <span className="font-mono">{s.callPrompt?.slice(0, 200) || "—"}</span> · max {s.callMaxDurationSec}s
 </div>
 )}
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
 <StepForm sequenceId={sequenceId} isFirst={steps.length === 0} onDone={() => { setAdding(false); router.refresh(); }} />
 )}
 </div>
 );
}

/** Adds a step, or changes `step`, whose kind stays. */
function StepForm({ sequenceId, step, isFirst, onDone }: { sequenceId: string; step?: Step; isFirst: boolean; onDone: () => void }) {
 const [kind, setKind] = useState<"EMAIL" | "CALL" | "WAIT">(step?.kind ?? "EMAIL");
 const [waitDays, setWaitDays] = useState(step?.waitDays ?? (isFirst ? 0 : 3));
 const [subject, setSubject] = useState(step?.subjectTemplate ?? "");
 const [body, setBody] = useState(step?.bodyTemplate ?? "");
 const [useAi, setUseAi] = useState(step?.useAiOpener ?? false);
 const [callPrompt, setCallPrompt] = useState(step?.callPrompt ?? "");
 const [callMax, setCallMax] = useState(step?.callMaxDurationSec ?? 300);
 const [submitting, setSubmitting] = useState(false);
 const [error, setError] = useState<string | null>(null);

 async function onSubmit(e: React.FormEvent) {
 e.preventDefault();
 setError(null);
 setSubmitting(true);
 try {
 const input = {
 waitDays,
 subjectTemplate: kind === "EMAIL" ? subject : undefined,
 bodyTemplate: kind === "EMAIL" ? body : undefined,
 useAiOpener: kind === "EMAIL" ? useAi : false,
 callPrompt: kind === "CALL" ? callPrompt : undefined,
 callMaxDurationSec: kind === "CALL" ? callMax : undefined,
 };
 const res = step
 ? await patchOutreachStep(sequenceId, step.id, { ...input, ...(kind === "EMAIL" && body !== step.bodyTemplate && OLD_PLAIN_TEXT) })
 : await addOutreachStep(sequenceId, { kind, ...input });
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
 <span>Kind</span>
 <select value={kind} disabled={!!step} onChange={(e) => setKind(e.target.value as never)} className="mt-1 block w-full rounded border border-zinc-300 bg-transparent px-2 py-1">
 <option value="EMAIL">EMAIL</option>
 <option value="CALL">CALL</option>
 <option value="WAIT">WAIT</option>
 </select>
 </label>
 <label className="block text-sm col-span-2">
 <span>Wait days (before this step)</span>
 <input type="number" min={0} max={60} value={waitDays} onChange={(e) => setWaitDays(Number(e.target.value))} className="mt-1 block w-full rounded border border-zinc-300 bg-transparent px-2 py-1" />
 </label>
 </div>
 {kind === "EMAIL" && (
 <>
 <label className="block text-sm">
 <span>Subject</span>
 <input value={subject} onChange={(e) => setSubject(e.target.value)} required placeholder="quick question about {{businessName}}" className="mt-1 block w-full rounded border border-zinc-300 bg-transparent px-2 py-1 font-mono" />
 </label>
 <label className="block text-sm">
 <span>Body (HTML)</span>
 <textarea value={body} onChange={(e) => setBody(e.target.value)} required rows={6} className="mt-1 block w-full rounded border border-zinc-300 bg-transparent px-2 py-1 font-mono text-xs" />
 </label>
 <label className="flex items-center gap-2 text-sm">
 <input type="checkbox" checked={useAi} onChange={(e) => setUseAi(e.target.checked)} />
 Use AI opener
 </label>
 </>
 )}
 {kind === "CALL" && (
 <>
 <label className="block text-sm">
 <span>Call prompt (system message overlay)</span>
 <textarea value={callPrompt} onChange={(e) => setCallPrompt(e.target.value)} rows={4} className="mt-1 block w-full rounded border border-zinc-300 bg-transparent px-2 py-1" />
 </label>
 <label className="block text-sm">
 <span>Max duration (seconds)</span>
 <input type="number" min={30} max={900} value={callMax} onChange={(e) => setCallMax(Number(e.target.value))} className="mt-1 block w-full rounded border border-zinc-300 bg-transparent px-2 py-1" />
 </label>
 </>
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

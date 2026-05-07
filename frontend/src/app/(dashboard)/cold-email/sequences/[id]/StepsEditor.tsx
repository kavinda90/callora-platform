"use client";
import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import {
  addColdStep,
  deleteColdStep,
  lintColdEmailPreview,
} from "@/app/actions/cold-email";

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
}: {
  sequenceId: string;
  steps: Step[];
}) {
  const router = useRouter();
  const [adding, setAdding] = useState(false);
  const [pending, start] = useTransition();

  return (
    <div className="space-y-3">
      {steps.length === 0 && (
        <div className="text-sm text-zinc-500">No steps yet — add one to define what gets sent.</div>
      )}
      {steps.map((s) => (
        <div
          key={s.id}
          className="rounded-lg border border-zinc-200 dark:border-zinc-800 p-3 text-sm"
        >
          <div className="flex items-center justify-between">
            <div className="font-medium">
              Step {s.order} {s.useAiOpener && <span className="text-xs px-1.5 py-0.5 rounded bg-indigo-500/10 text-indigo-400 ml-2">AI opener</span>}
            </div>
            <button
              onClick={() =>
                start(async () => {
                  if (!confirm("Delete this step?")) return;
                  await deleteColdStep(sequenceId, s.id);
                  router.refresh();
                })
              }
              disabled={pending}
              className="text-xs text-red-500 hover:underline"
            >
              Delete
            </button>
          </div>
          <div className="text-xs text-zinc-500 mt-1">
            Wait {s.waitDays}d · Subject: <span className="font-mono">{s.subjectTemplate}</span>
          </div>
          <pre className="text-xs mt-2 p-2 rounded bg-zinc-50 dark:bg-zinc-900 max-h-32 overflow-auto whitespace-pre-wrap">
            {s.bodyTemplate}
          </pre>
        </div>
      ))}
      {!adding ? (
        <button
          onClick={() => setAdding(true)}
          className="text-sm px-3 py-1.5 rounded border border-zinc-300 dark:border-zinc-700 hover:bg-zinc-50 dark:hover:bg-zinc-900"
        >
          + Add Step
        </button>
      ) : (
        <NewStepForm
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

function NewStepForm({
  sequenceId,
  isFirstStep,
  onDone,
}: {
  sequenceId: string;
  isFirstStep: boolean;
  onDone: () => void;
}) {
  const [waitDays, setWaitDays] = useState(isFirstStep ? 0 : 3);
  const [subject, setSubject] = useState("");
  const [body, setBody] = useState("");
  const [useAi, setUseAi] = useState(false);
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
      await addColdStep(sequenceId, {
        waitDays,
        subjectTemplate: subject,
        bodyTemplate: body,
        useAiOpener: useAi,
      });
      onDone();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <form onSubmit={onSubmit} className="rounded-lg border border-zinc-200 dark:border-zinc-800 p-4 space-y-3 max-w-2xl">
      <div className="grid grid-cols-3 gap-3">
        <label className="block text-sm">
          <span>Wait days</span>
          <input type="number" min={0} max={60} value={waitDays} onChange={(e) => setWaitDays(Number(e.target.value))} className="mt-1 block w-full rounded border border-zinc-300 dark:border-zinc-700 bg-transparent px-2 py-1" />
        </label>
        <label className="col-span-2 block text-sm">
          <span>Subject template</span>
          <input value={subject} onChange={(e) => setSubject(e.target.value)} required placeholder="quick question about {{businessName}}" className="mt-1 block w-full rounded border border-zinc-300 dark:border-zinc-700 bg-transparent px-2 py-1 font-mono" />
        </label>
      </div>
      <label className="block text-sm">
        <span>Body (HTML, supports {`{{firstName}}`}, {`{{businessName}}`}{useAi && ", {{aiOpener}}"})</span>
        <textarea
          value={body}
          onChange={(e) => setBody(e.target.value)}
          required
          rows={8}
          className="mt-1 block w-full rounded border border-zinc-300 dark:border-zinc-700 bg-transparent px-2 py-1 font-mono text-xs"
        />
      </label>
      <label className="flex items-center gap-2 text-sm">
        <input type="checkbox" checked={useAi} onChange={(e) => setUseAi(e.target.checked)} />
        Use AI opener (Gemini-generated, cached per recipient)
      </label>
      <div className="flex gap-2">
        <button type="button" onClick={runLint} className="text-xs px-2 py-1 rounded border border-zinc-300 dark:border-zinc-700">
          Run spam lint
        </button>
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
      {error && <div className="text-xs text-red-500">{error}</div>}
      <div className="flex gap-2">
        <button type="submit" disabled={submitting} className="text-sm px-3 py-1.5 rounded bg-indigo-600 text-white hover:bg-indigo-700 disabled:opacity-50">
          {submitting ? "Adding…" : "Add Step"}
        </button>
        <button type="button" onClick={onDone} className="text-sm px-3 py-1.5 rounded border border-zinc-300 dark:border-zinc-700">
          Cancel
        </button>
      </div>
    </form>
  );
}

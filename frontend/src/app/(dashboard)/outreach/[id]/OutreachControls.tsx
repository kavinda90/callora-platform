"use client";
import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import {
  launchOutreach,
  pauseOutreach,
  resumeOutreach,
  addOutreachRecipients,
} from "@/app/actions/outreach";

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

  const fire = (fn: () => Promise<unknown>) =>
    start(async () => {
      try {
        await fn();
        router.refresh();
      } catch (err) {
        alert((err as Error).message);
      }
    });

  return (
    <div className="space-y-2">
      <div className="flex gap-2">
        <button onClick={() => setShowAdd((v) => !v)} className="text-sm px-3 py-1.5 rounded border border-zinc-300 dark:border-zinc-700 hover:bg-zinc-50 dark:hover:bg-zinc-900">
          {showAdd ? "Cancel" : "Add Recipients"}
        </button>
        {(status === "DRAFT" || status === "PAUSED") && (
          <button
            onClick={() => fire(() => (status === "DRAFT" ? launchOutreach(sequenceId) : resumeOutreach(sequenceId)))}
            disabled={pending}
            className="text-sm px-3 py-1.5 rounded bg-emerald-600 text-white hover:bg-emerald-700 disabled:opacity-50"
          >
            {status === "DRAFT" ? "Launch" : "Resume"}
          </button>
        )}
        {status === "RUNNING" && (
          <button
            onClick={() => fire(() => pauseOutreach(sequenceId))}
            disabled={pending}
            className="text-sm px-3 py-1.5 rounded border border-zinc-300 dark:border-zinc-700 hover:bg-zinc-50 dark:hover:bg-zinc-900 disabled:opacity-50"
          >
            Pause
          </button>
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
    <form onSubmit={onSubmit} className="rounded-lg border border-zinc-200 dark:border-zinc-800 p-3 max-w-2xl">
      <p className="text-xs text-zinc-500 mb-1">One per line: <code>email,phone</code> (either column may be blank).</p>
      <textarea value={text} onChange={(e) => setText(e.target.value)} rows={4} className="w-full rounded border border-zinc-300 dark:border-zinc-700 bg-transparent p-2 text-sm font-mono" />
      {error && <div className="text-xs text-red-500 mt-1">{error}</div>}
      <button type="submit" disabled={submitting} className="mt-2 text-sm px-3 py-1.5 rounded bg-indigo-600 text-white hover:bg-indigo-700 disabled:opacity-50">
        {submitting ? "Adding…" : "Add"}
      </button>
    </form>
  );
}

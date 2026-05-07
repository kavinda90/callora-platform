"use client";
import { useState } from "react";
import { useRouter } from "next/navigation";
import { addColdRecipients } from "@/app/actions/cold-email";

export default function RecipientsAdder({ sequenceId }: { sequenceId: string }) {
  const router = useRouter();
  const [text, setText] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [result, setResult] = useState<string | null>(null);

  async function onAdd() {
    setResult(null);
    const lines = text
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    const emails = lines
      .filter((l) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(l))
      .map((email) => ({ email }));
    if (!emails.length) {
      setResult("No valid emails detected.");
      return;
    }
    setSubmitting(true);
    try {
      const r = await addColdRecipients(sequenceId, emails);
      setResult(`Added ${r.inserted}, skipped ${r.skipped}, suppressed ${r.suppressed}.`);
      setText("");
      router.refresh();
    } catch (err) {
      setResult((err as Error).message);
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="rounded-lg border border-zinc-200 dark:border-zinc-800 p-3 max-w-2xl">
      <p className="text-xs text-zinc-500 mb-2">
        Paste one email per line. Suppression list and duplicates are filtered automatically.
      </p>
      <textarea
        value={text}
        onChange={(e) => setText(e.target.value)}
        rows={4}
        placeholder="alice@example.com&#10;bob@example.com"
        className="w-full rounded border border-zinc-300 dark:border-zinc-700 bg-transparent p-2 text-sm font-mono"
      />
      <div className="mt-2 flex items-center gap-3">
        <button
          onClick={onAdd}
          disabled={submitting}
          className="text-sm px-3 py-1.5 rounded bg-indigo-600 text-white hover:bg-indigo-700 disabled:opacity-50"
        >
          {submitting ? "Adding…" : "Add Recipients"}
        </button>
        {result && <span className="text-xs text-zinc-500">{result}</span>}
      </div>
    </div>
  );
}

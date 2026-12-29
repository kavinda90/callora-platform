"use client";

import { useState } from "react";
import { unstable_rethrow, useRouter } from "next/navigation";
import { createNote } from "@/app/actions/notes";
import { Button } from "@/components/ui/button";

export function NoteForm({ contactId }: { contactId: string }) {
  const [content, setContent] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const router = useRouter();

  async function add(e: React.FormEvent) {
    e.preventDefault();
    setSaving(true);
    setError("");
    try {
      const result = await createNote({ content: content.trim(), contactId });
      if (result.explanation) return setError(result.explanation);
      setContent("");
      router.refresh();
    } catch (err) {
      unstable_rethrow(err);
      setError("The note couldn't be saved. Please try again.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <form onSubmit={add} className="mb-4">
      <div className="flex gap-2">
        <textarea
          value={content}
          onChange={(e) => setContent(e.target.value)}
          placeholder="Add a note…"
          aria-label="Note"
          rows={2}
          maxLength={5000}
          className="flex-1 rounded-lg border border-ink-200 bg-white px-3 py-2 text-sm text-ink-900 placeholder:text-ink-400 focus:border-red-500 focus:outline-none focus:ring-1 focus:ring-red-500"
        />
        <Button type="submit" disabled={saving || !content.trim()}>
          {saving ? "Saving…" : "Add"}
        </Button>
      </div>
      {error && <p role="alert" className="mt-1 text-sm text-red-600">{error}</p>}
    </form>
  );
}

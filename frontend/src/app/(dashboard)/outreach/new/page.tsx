"use client";
import { useState } from "react";
import { useRouter } from "next/navigation";
import { createOutreachSequence } from "@/app/actions/outreach";

export default function NewOutreachPage() {
  const router = useRouter();
  const [name, setName] = useState("");
  const [persona, setPersona] = useState("");
  const [stopReply, setStopReply] = useState(true);
  const [stopBooked, setStopBooked] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setSubmitting(true);
    try {
      const r = await createOutreachSequence({
        name: name.trim(),
        personaFromName: persona.trim(),
        stopOnReply: stopReply,
        stopOnCallBooked: stopBooked,
      });
      router.push(`/outreach/${r.id}`);
    } catch (err) {
      setError((err as Error).message);
      setSubmitting(false);
    }
  }

  return (
    <div className="max-w-xl">
      <h1 className="text-2xl font-semibold">New Outreach Sequence</h1>
      <p className="text-sm text-zinc-500 mt-1 mb-6">
        Multi-channel: combine email, AI call, and wait steps in any order.
      </p>
      <form onSubmit={onSubmit} className="space-y-4">
        <label className="block">
          <span className="text-sm font-medium">Name</span>
          <input value={name} onChange={(e) => setName(e.target.value)} required className="mt-1 block w-full rounded border border-zinc-300 dark:border-zinc-700 bg-transparent px-3 py-2 text-sm" />
        </label>
        <label className="block">
          <span className="text-sm font-medium">Persona (display name on emails)</span>
          <input value={persona} onChange={(e) => setPersona(e.target.value)} required className="mt-1 block w-full rounded border border-zinc-300 dark:border-zinc-700 bg-transparent px-3 py-2 text-sm" />
        </label>
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={stopReply} onChange={(e) => setStopReply(e.target.checked)} />
          Stop sequence when recipient replies
        </label>
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={stopBooked} onChange={(e) => setStopBooked(e.target.checked)} />
          Stop sequence when call is booked
        </label>
        {error && <div className="text-xs text-red-500">{error}</div>}
        <button type="submit" disabled={submitting} className="text-sm px-3 py-1.5 rounded bg-indigo-600 text-white hover:bg-indigo-700 disabled:opacity-50">
          {submitting ? "Creating…" : "Create"}
        </button>
      </form>
    </div>
  );
}

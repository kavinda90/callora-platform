"use client";
import { useState } from "react";
import { useRouter } from "next/navigation";
import { createColdSequence } from "@/app/actions/cold-email";

export default function NewSequencePage() {
  const router = useRouter();
  const [name, setName] = useState("");
  const [persona, setPersona] = useState("");
  const [replyTo, setReplyTo] = useState("");
  const [stopOnReply, setStopOnReply] = useState(true);
  const [throttle, setThrottle] = useState(60);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setSubmitting(true);
    try {
      const r = await createColdSequence({
        name: name.trim(),
        personaFromName: persona.trim(),
        personaReplyTo: replyTo.trim() || null,
        stopOnReply,
        throttlePerHour: throttle,
      });
      router.push(`/cold-email/sequences/${r.id}`);
    } catch (err) {
      setError((err as Error).message);
      setSubmitting(false);
    }
  }

  return (
    <div className="max-w-xl">
      <h1 className="text-2xl font-semibold">New Sequence</h1>
      <p className="text-sm text-zinc-500 dark:text-zinc-400 mt-1 mb-6">
        Create a draft sequence — you can add steps and recipients before launching.
      </p>
      <form onSubmit={onSubmit} className="space-y-4">
        <label className="block">
          <span className="text-sm font-medium">Sequence name</span>
          <input value={name} onChange={(e) => setName(e.target.value)} required className="mt-1 block w-full rounded border border-zinc-300 dark:border-zinc-700 bg-transparent px-3 py-2 text-sm" />
        </label>
        <label className="block">
          <span className="text-sm font-medium">Persona (display name)</span>
          <input value={persona} onChange={(e) => setPersona(e.target.value)} required placeholder="John from Acme" className="mt-1 block w-full rounded border border-zinc-300 dark:border-zinc-700 bg-transparent px-3 py-2 text-sm" />
        </label>
        <label className="block">
          <span className="text-sm font-medium">Reply-To override (optional)</span>
          <input type="email" value={replyTo} onChange={(e) => setReplyTo(e.target.value)} placeholder="john@your-domain.com" className="mt-1 block w-full rounded border border-zinc-300 dark:border-zinc-700 bg-transparent px-3 py-2 text-sm" />
        </label>
        <label className="block">
          <span className="text-sm font-medium">Throttle (sends/hour)</span>
          <input type="number" min={1} max={1000} value={throttle} onChange={(e) => setThrottle(Number(e.target.value))} className="mt-1 block w-full rounded border border-zinc-300 dark:border-zinc-700 bg-transparent px-3 py-2 text-sm" />
        </label>
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={stopOnReply} onChange={(e) => setStopOnReply(e.target.checked)} />
          Stop sending to a recipient when they reply
        </label>
        {error && <div className="text-xs text-red-500">{error}</div>}
        <button type="submit" disabled={submitting} className="text-sm px-3 py-1.5 rounded bg-indigo-600 text-white hover:bg-indigo-700 disabled:opacity-50">
          {submitting ? "Creating…" : "Create"}
        </button>
      </form>
    </div>
  );
}

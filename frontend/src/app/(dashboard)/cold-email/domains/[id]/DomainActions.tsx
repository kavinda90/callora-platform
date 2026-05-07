"use client";
import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { verifyColdDomain, addColdSender } from "@/app/actions/cold-email";

export default function DomainActions({ domainId }: { domainId: string }) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [msg, setMsg] = useState<string | null>(null);
  const [show, setShow] = useState(false);

  function onVerify() {
    setMsg(null);
    start(async () => {
      try {
        const r = await verifyColdDomain(domainId);
        setMsg(`Verified — Resend status: ${r.resendStatus}`);
        router.refresh();
      } catch (err) {
        setMsg(`Verify failed: ${(err as Error).message}`);
      }
    });
  }

  return (
    <div className="space-y-3">
      <div className="flex gap-2">
        <button
          onClick={onVerify}
          disabled={pending}
          className="text-sm px-3 py-1.5 rounded border border-zinc-300 dark:border-zinc-700 hover:bg-zinc-50 dark:hover:bg-zinc-900 disabled:opacity-50"
        >
          {pending ? "Verifying…" : "Verify DNS"}
        </button>
        <button
          onClick={() => setShow((v) => !v)}
          className="text-sm px-3 py-1.5 rounded border border-zinc-300 dark:border-zinc-700 hover:bg-zinc-50 dark:hover:bg-zinc-900"
        >
          {show ? "Cancel" : "Add Sender"}
        </button>
      </div>
      {msg && <div className="text-xs text-zinc-500">{msg}</div>}
      {show && <SenderForm domainId={domainId} onDone={() => { setShow(false); router.refresh(); }} />}
    </div>
  );
}

function SenderForm({ domainId, onDone }: { domainId: string; onDone: () => void }) {
  const [fromEmail, setFromEmail] = useState("");
  const [fromName, setFromName] = useState("");
  const [replyToEmail, setReplyToEmail] = useState("");
  const [dailyCap, setDailyCap] = useState(50);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setSubmitting(true);
    try {
      await addColdSender(domainId, {
        fromEmail: fromEmail.trim().toLowerCase(),
        fromName: fromName.trim(),
        replyToEmail: replyToEmail.trim() || null,
        dailyCap,
      });
      onDone();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <form onSubmit={onSubmit} className="rounded-lg border border-zinc-200 dark:border-zinc-800 p-4 space-y-3 max-w-xl">
      <div className="grid grid-cols-2 gap-3">
        <label className="block text-sm">
          <span>From email</span>
          <input value={fromEmail} onChange={(e) => setFromEmail(e.target.value)} required placeholder="john@your-domain.com" className="mt-1 block w-full rounded border border-zinc-300 dark:border-zinc-700 bg-transparent px-2 py-1" />
        </label>
        <label className="block text-sm">
          <span>From name</span>
          <input value={fromName} onChange={(e) => setFromName(e.target.value)} required placeholder="John from Acme" className="mt-1 block w-full rounded border border-zinc-300 dark:border-zinc-700 bg-transparent px-2 py-1" />
        </label>
        <label className="block text-sm">
          <span>Reply-To (optional)</span>
          <input value={replyToEmail} onChange={(e) => setReplyToEmail(e.target.value)} placeholder="replies@your-domain.com" className="mt-1 block w-full rounded border border-zinc-300 dark:border-zinc-700 bg-transparent px-2 py-1" />
        </label>
        <label className="block text-sm">
          <span>Daily cap</span>
          <input type="number" min={1} max={500} value={dailyCap} onChange={(e) => setDailyCap(Number(e.target.value))} className="mt-1 block w-full rounded border border-zinc-300 dark:border-zinc-700 bg-transparent px-2 py-1" />
        </label>
      </div>
      {error && <div className="text-xs text-red-500">{error}</div>}
      <button type="submit" disabled={submitting} className="text-sm px-3 py-1.5 rounded bg-indigo-600 text-white hover:bg-indigo-700 disabled:opacity-50">
        {submitting ? "Adding…" : "Add Sender"}
      </button>
    </form>
  );
}

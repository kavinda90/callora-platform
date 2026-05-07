"use client";
import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { createEscalation, deleteEscalation } from "@/app/actions/call-config";

export default function EscalationTab({ initial }: { initial: any[] }) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [phone, setPhone] = useState("");
  const [label, setLabel] = useState("");
  const [priority, setPriority] = useState(100);
  const [error, setError] = useState<string | null>(null);

  function onAdd(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    start(async () => {
      try {
        await createEscalation({
          phoneE164: phone.trim(),
          label: label.trim() || null,
          priority,
        });
        setPhone(""); setLabel("");
        router.refresh();
      } catch (err) {
        setError((err as Error).message);
      }
    });
  }

  return (
    <div className="space-y-3">
      {!initial.length ? (
        <div className="text-sm text-zinc-500">No routes — escalate_to_human will tell prospects you&apos;ll call them back.</div>
      ) : (
        <ul className="rounded-lg border border-zinc-200 dark:border-zinc-800 divide-y divide-zinc-200 dark:divide-zinc-800">
          {initial.map((r) => (
            <li key={r.id} className="px-3 py-2 text-sm flex items-center justify-between">
              <div>
                <span className="font-mono">{r.phoneE164}</span>
                <span className="ml-2">{r.label ?? ""}</span>
                <span className="text-xs text-zinc-500 ml-2">priority {r.priority}</span>
              </div>
              <button
                onClick={() => start(async () => { await deleteEscalation(r.id); router.refresh(); })}
                disabled={pending}
                className="text-xs text-red-500 hover:underline"
              >
                Remove
              </button>
            </li>
          ))}
        </ul>
      )}
      <form onSubmit={onAdd} className="rounded-lg border border-zinc-200 dark:border-zinc-800 p-3 grid grid-cols-4 gap-2 items-end">
        <label className="text-sm"><span>Phone (E.164)</span><input value={phone} onChange={(e) => setPhone(e.target.value)} required placeholder="+15551234567" className="mt-1 block w-full rounded border border-zinc-300 dark:border-zinc-700 bg-transparent px-2 py-1 font-mono" /></label>
        <label className="text-sm col-span-2"><span>Label</span><input value={label} onChange={(e) => setLabel(e.target.value)} placeholder="Sales team" className="mt-1 block w-full rounded border border-zinc-300 dark:border-zinc-700 bg-transparent px-2 py-1" /></label>
        <label className="text-sm"><span>Priority</span><input type="number" value={priority} onChange={(e) => setPriority(Number(e.target.value))} className="mt-1 block w-full rounded border border-zinc-300 dark:border-zinc-700 bg-transparent px-2 py-1" /></label>
        <button type="submit" disabled={pending} className="col-span-4 text-sm px-3 py-1.5 rounded bg-indigo-600 text-white hover:bg-indigo-700 disabled:opacity-50 mt-2">
          {pending ? "Adding…" : "Add Route"}
        </button>
        {error && <div className="col-span-4 text-xs text-red-500">{error}</div>}
      </form>
    </div>
  );
}

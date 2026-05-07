"use client";
import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { generateCoachingDigest } from "@/app/actions/coaching";

export default function GenerateButton() {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [msg, setMsg] = useState<string | null>(null);

  function onClick() {
    setMsg(null);
    start(async () => {
      try {
        const r = await generateCoachingDigest({ userId: null });
        setMsg(r?.status ? `Status: ${r.status}` : "Done");
        router.refresh();
      } catch (err) {
        setMsg((err as Error).message);
      }
    });
  }
  return (
    <div className="flex items-center gap-2">
      {msg && <span className="text-xs text-zinc-500">{msg}</span>}
      <button onClick={onClick} disabled={pending} className="text-sm px-3 py-1.5 rounded bg-indigo-600 text-white hover:bg-indigo-700 disabled:opacity-50">
        {pending ? "Generating…" : "Generate now (org-wide)"}
      </button>
    </div>
  );
}

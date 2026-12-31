"use client";
import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { generateCoachingDigest } from "@/app/actions/coaching";
import { Button } from "@/components/ui/button";

export default function GenerateButton({ team }: { team: boolean }) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [msg, setMsg] = useState<string | null>(null);

  function onClick() {
    setMsg(null);
    start(async () => {
      try {
        const r = await generateCoachingDigest({ userId: null });
        setMsg(r?.explanation ?? (r?.status ? `Status: ${r.status}` : "Done"));
        router.refresh();
      } catch (err) {
        setMsg((err as Error).message);
      }
    });
  }
  return (
    <div className="flex items-center gap-2">
      {msg && <span className="text-xs text-zinc-500">{msg}</span>}
      <Button onClick={onClick} disabled={pending} size="sm">
        {pending ? "Generating…" : team ? "Generate now (org-wide)" : "Generate my report"}
      </Button>
    </div>
  );
}

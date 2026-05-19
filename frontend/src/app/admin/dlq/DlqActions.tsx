"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { platformPost } from "../actions/platformProxy";
import { Button } from "@/components/ui/button";

export default function DlqActions({
  queue,
  jobId,
}: {
  queue: string;
  jobId: string;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);

  async function call(action: "retry" | "discard") {
    if (action === "discard" && !confirm(`Discard job ${jobId}?`)) return;
    setBusy(true);
    const r = await platformPost(`/dlq/${queue}/${jobId}/${action}`);
    setBusy(false);
    if (!r.ok) alert(r.error);
    else router.refresh();
  }

  return (
    <div className="flex gap-1">
      <Button
        onClick={() => call("retry")}
        disabled={busy}
        size="sm"
      >
        Retry
      </Button>
      <Button
        onClick={() => call("discard")}
        disabled={busy}
        variant="destructive"
        size="sm"
      >
        Discard
      </Button>
    </div>
  );
}

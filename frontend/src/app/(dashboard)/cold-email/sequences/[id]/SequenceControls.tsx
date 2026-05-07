"use client";
import { useTransition } from "react";
import { useRouter } from "next/navigation";
import {
  launchColdSequence,
  pauseColdSequence,
  resumeColdSequence,
} from "@/app/actions/cold-email";

export default function SequenceControls({
  sequenceId,
  status,
}: {
  sequenceId: string;
  status: string;
}) {
  const router = useRouter();
  const [pending, start] = useTransition();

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
    <div className="flex gap-2">
      {(status === "DRAFT" || status === "PAUSED") && (
        <button
          onClick={() =>
            fire(async () => {
              if (status === "DRAFT") await launchColdSequence(sequenceId);
              else await resumeColdSequence(sequenceId);
            })
          }
          disabled={pending}
          className="text-sm px-3 py-1.5 rounded bg-emerald-600 text-white hover:bg-emerald-700 disabled:opacity-50"
        >
          {status === "DRAFT" ? "Launch" : "Resume"}
        </button>
      )}
      {status === "RUNNING" && (
        <button
          onClick={() => fire(() => pauseColdSequence(sequenceId))}
          disabled={pending}
          className="text-sm px-3 py-1.5 rounded border border-zinc-300 dark:border-zinc-700 hover:bg-zinc-50 dark:hover:bg-zinc-900 disabled:opacity-50"
        >
          Pause
        </button>
      )}
    </div>
  );
}

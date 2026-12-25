"use client";
import { useTransition } from "react";
import { useRouter, unstable_rethrow } from "next/navigation";
import {
 launchColdSequence,
 pauseColdSequence,
 resumeColdSequence,
} from "@/app/actions/cold-email";
import { Button } from "@/components/ui/button";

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
 unstable_rethrow(err);
 alert((err as Error).message);
 }
 });

 return (
 <div className="flex gap-2">
 {(status === "DRAFT" || status === "PAUSED") && (
 <Button
 onClick={() =>
 fire(async () => {
 if (status === "DRAFT") await launchColdSequence(sequenceId);
 else await resumeColdSequence(sequenceId);
 })
 }
 disabled={pending}
 size="sm"
 className="bg-emerald-600 hover:bg-emerald-700"
 >
 {status === "DRAFT" ? "Launch" : "Resume"}
 </Button>
 )}
 {status === "RUNNING" && (
 <Button
 onClick={() => fire(() => pauseColdSequence(sequenceId))}
 disabled={pending}
 variant="outline"
 size="sm"
 >
 Pause
 </Button>
 )}
 </div>
 );
}

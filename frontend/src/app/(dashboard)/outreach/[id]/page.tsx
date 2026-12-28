import { unstable_rethrow } from "next/navigation";
import { getOutreachSequence } from "@/app/actions/outreach";
import { PausedReason } from "@/components/paused-reason";
import OutreachBuilder from "./OutreachBuilder";
import OutreachControls from "./OutreachControls";

export const dynamic = "force-dynamic";

export default async function OutreachDetail({ params }: { params: Promise<{ id: string }> }) {
 const { id } = await params;
 let seq: any = null;
 try {
 seq = await getOutreachSequence(id);
 } catch (err) {
  unstable_rethrow(err);
 return (
 <div className="rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-700 ">
 {(err as Error).message}
 </div>
 );
 }
 return (
 <div className="space-y-8">
 <div className="flex items-start justify-between">
 <div>
 <h1 className="text-2xl font-semibold">{seq.name}</h1>
 <p className="text-sm text-zinc-500 mt-1">
 {seq.status} · {seq.totalRecipients} recipients · {seq.totalSent} sent · {seq.totalReplied} replied · {seq.totalBooked} booked
 </p>
 </div>
 <OutreachControls sequenceId={seq.id} status={seq.status} />
 </div>
 <PausedReason reason={seq.pausedReason} />
 {seq.unknownRecipients > 0 && (
 <p className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900">
 {seq.unknownRecipients === 1
 ? "1 person: result unknown, may have been contacted. They get no further steps."
 : `${seq.unknownRecipients} people: result unknown, may have been contacted. They get no further steps.`}
 </p>
 )}
 <OutreachBuilder sequenceId={seq.id} steps={seq.steps ?? []} status={seq.status} />
 </div>
 );
}

import { getOutreachSequence } from "@/app/actions/outreach";
import OutreachBuilder from "./OutreachBuilder";
import OutreachControls from "./OutreachControls";

export const dynamic = "force-dynamic";

export default async function OutreachDetail({ params }: { params: { id: string } }) {
  let seq: any = null;
  try {
    seq = await getOutreachSequence(params.id);
  } catch (err) {
    return (
      <div className="rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-700 dark:border-red-800 dark:bg-red-500/10 dark:text-red-400">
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
      <OutreachBuilder sequenceId={seq.id} steps={seq.steps ?? []} />
    </div>
  );
}

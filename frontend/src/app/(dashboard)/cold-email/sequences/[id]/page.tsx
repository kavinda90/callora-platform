import {
  getColdSequence,
  listColdRecipients,
  listColdReplies,
} from "@/app/actions/cold-email";
import SequenceControls from "./SequenceControls";
import StepsEditor from "./StepsEditor";
import RecipientsAdder from "./RecipientsAdder";

export const dynamic = "force-dynamic";

export default async function SequenceDetail({ params }: { params: { id: string } }) {
  let seq: any = null;
  let recipients: any[] = [];
  let replies: any[] = [];
  try {
    const [s, r, rep] = await Promise.all([
      getColdSequence(params.id),
      listColdRecipients(params.id, { limit: 100 }),
      listColdReplies(params.id, { limit: 50 }),
    ]);
    seq = s;
    recipients = r.items ?? [];
    replies = rep.items ?? [];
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
          <p className="text-sm text-zinc-500 dark:text-zinc-400 mt-1">
            Status {seq.status} · {seq.totalRecipients} recipients · {seq.totalSent} sent ·{" "}
            {seq.totalOpened} opened · {seq.totalReplied} replied
          </p>
        </div>
        <SequenceControls sequenceId={seq.id} status={seq.status} />
      </div>

      <section>
        <h2 className="text-sm font-semibold mb-2">Steps</h2>
        <StepsEditor sequenceId={seq.id} steps={seq.steps ?? []} />
      </section>

      <section>
        <h2 className="text-sm font-semibold mb-2">Recipients</h2>
        <RecipientsAdder sequenceId={seq.id} />
        <div className="mt-3 rounded-lg border border-zinc-200 dark:border-zinc-800 overflow-hidden">
          <table className="w-full text-sm">
            <thead className="bg-zinc-50 dark:bg-zinc-900 text-zinc-500">
              <tr>
                <th className="text-left px-3 py-2 font-medium">Email</th>
                <th className="text-left px-3 py-2 font-medium">Status</th>
                <th className="text-left px-3 py-2 font-medium">Step</th>
                <th className="text-left px-3 py-2 font-medium">Verified</th>
                <th className="text-left px-3 py-2 font-medium">Next send</th>
              </tr>
            </thead>
            <tbody>
              {recipients.length === 0 ? (
                <tr>
                  <td colSpan={5} className="px-3 py-6 text-center text-zinc-500">
                    No recipients yet.
                  </td>
                </tr>
              ) : (
                recipients.map((r) => (
                  <tr key={r.id} className="border-t border-zinc-200 dark:border-zinc-800">
                    <td className="px-3 py-2 font-mono text-xs">{r.email}</td>
                    <td className="px-3 py-2">{r.status}</td>
                    <td className="px-3 py-2">{r.currentStep}</td>
                    <td className="px-3 py-2">{r.verificationResult ?? "—"}</td>
                    <td className="px-3 py-2 text-xs">
                      {r.nextSendAt ? new Date(r.nextSendAt).toLocaleString() : "—"}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>

      <section>
        <h2 className="text-sm font-semibold mb-2">Replies</h2>
        {replies.length === 0 ? (
          <div className="text-sm text-zinc-500">No replies yet.</div>
        ) : (
          <ul className="space-y-2">
            {replies.map((rep) => (
              <li key={rep.id} className="rounded-lg border border-zinc-200 dark:border-zinc-800 p-3 text-sm">
                <div className="flex items-center justify-between">
                  <div className="font-medium">{rep.fromEmail}</div>
                  <span className={`text-xs px-2 py-0.5 rounded ${
                    rep.classification === "INTERESTED" ? "bg-emerald-500/10 text-emerald-400" :
                    rep.classification === "UNSUBSCRIBE" ? "bg-red-500/10 text-red-400" :
                    rep.classification === "OOO" ? "bg-amber-500/10 text-amber-400" :
                    "bg-zinc-500/10 text-zinc-400"
                  }`}>
                    {rep.classification}
                  </span>
                </div>
                <div className="text-xs text-zinc-500 mt-1">{rep.subject}</div>
                {rep.summary && <div className="text-xs mt-2 italic">{rep.summary}</div>}
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}

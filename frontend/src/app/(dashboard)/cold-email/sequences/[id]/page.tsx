import { unstable_rethrow } from "next/navigation";
import {
 getColdSequence,
 listColdRecipients,
 listColdReplies,
} from "@/app/actions/cold-email";
import { AttemptTime } from "@/components/lead-call-details";
import { PausedReason } from "@/components/paused-reason";
import SequenceControls from "./SequenceControls";
import StepsEditor from "./StepsEditor";
import RecipientsAdder from "./RecipientsAdder";

export const dynamic = "force-dynamic";

export default async function SequenceDetail({ params }: { params: Promise<{ id: string }> }) {
 const { id } = await params;
 let seq: any = null;
 let recipients: any[] = [];
 let replies: any[] = [];
 try {
 const [s, r, rep] = await Promise.all([
 getColdSequence(id),
 listColdRecipients(id, { limit: 100 }),
 listColdReplies(id, { limit: 50 }),
 ]);
 seq = s;
 recipients = r.items ?? [];
 replies = rep.items ?? [];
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
 Status {seq.status} · {seq.totalRecipients} recipients · {seq.totalSent} sent ·{" "}
 {seq.totalOpened} opened · {seq.totalReplied} replied
 </p>
 </div>
 <SequenceControls sequenceId={seq.id} status={seq.status} />
 </div>
 <PausedReason reason={seq.pausedReason} />

 <section>
 <h2 className="text-sm font-semibold mb-2">Steps</h2>
 <StepsEditor sequenceId={seq.id} steps={seq.steps ?? []} status={seq.status} />
 </section>

 <section>
 <h2 className="text-sm font-semibold mb-2">Recipients</h2>
 <RecipientsAdder sequenceId={seq.id} />
 <div className="mt-3 rounded-lg border border-zinc-200 overflow-hidden">
 <table className="w-full text-sm">
 <thead className="bg-zinc-50 text-zinc-500">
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
 <tr key={r.id} className="border-t border-zinc-200 ">
 <td className="px-3 py-2 font-mono text-xs">{r.email}</td>
 <td className="px-3 py-2">
 {r.status}
 {r.unknownSendAt && (
 <div className="mt-1 flex flex-col items-start gap-0.5">
 <span className="inline-flex items-center rounded-md px-2 py-0.5 text-xs font-medium bg-amber-50 text-amber-700 ring-1 ring-amber-200">
 Result unknown: may have been sent
 </span>
 <AttemptTime iso={r.unknownSendAt} />
 <span className="text-xs text-zinc-500">No further emails from this sequence.</span>
 </div>
 )}
 </td>
 <td className="px-3 py-2">{r.currentStep}</td>
 <td className="px-3 py-2">{r.verificationResult ?? "—"}</td>
 <td className="px-3 py-2 text-xs">
 {r.nextSendAt && !r.unknownSendAt ? new Date(r.nextSendAt).toLocaleString() : "—"}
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
 <li key={rep.id} className="rounded-lg border border-zinc-200 p-3 text-sm">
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
 {rep.hasText === false && (
 <div className="text-xs mt-2 text-amber-700">
 This reply has no text that Callora could read. It may be a request to stop. If the text couldn&apos;t be
 loaded, Callora sends this person no more cold email or outreach.
 </div>
 )}
 </li>
 ))}
 </ul>
 )}
 </section>
 </div>
 );
}

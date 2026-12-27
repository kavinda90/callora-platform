import { unstable_rethrow } from "next/navigation";
import { getColdDomain } from "@/app/actions/cold-email";
import DomainActions from "./DomainActions";

export const dynamic = "force-dynamic";

// Rendered on the server, so the time zone is named rather than guessed.
const formatUtc = (date: Date) =>
 date.toLocaleString("en-US", {
 dateStyle: "medium",
 timeStyle: "short",
 timeZone: "UTC",
 }) + " UTC";

export default async function DomainDetail({ params }: { params: Promise<{ id: string }> }) {
 const { id } = await params;
 let domain: any = null;
 let dnsRecords: any[] = [];
 try {
 const r = await getColdDomain(id);
 domain = r.domain;
 dnsRecords = Array.isArray(r.dnsRecords) ? r.dnsRecords : [];
 } catch (err) {
  unstable_rethrow(err);
 return (
 <div className="rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-700 ">
 {(err as Error).message}
 </div>
 );
 }

 const auth = (k: boolean) => (k ? "✓" : "✗");
 const cooldownEnd =
 domain.status === "COOLDOWN" && domain.cooldownUntil ? new Date(domain.cooldownUntil) : null;

 return (
 <div className="space-y-6">
 <div>
 <h1 className="text-2xl font-semibold">{domain.domain}</h1>
 <p className="text-sm text-zinc-500 mt-1">
 Status: {domain.status} · Cap today {domain.sentToday ?? 0}/{domain.dailyCapCurrent}{" "}
 (target {domain.dailyCapTarget}) · Reputation {Math.round(domain.reputationScore)}
 </p>
 <p className="text-sm mt-1">
 SPF {auth(domain.spfVerified)} · DKIM {auth(domain.dkimVerified)}
 </p>
 </div>

 {cooldownEnd && (
 <div className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-800">
 Cooldown ends {formatUtc(cooldownEnd)}. We check this domain again at our first daily check after that.
 </div>
 )}
 {domain.status === "SUSPENDED" && (
 <div className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-800">
 This domain is suspended. Only Callora can lift this. No cold email is sent from this domain until then.
 </div>
 )}

 {!domain.warmupStartedAt && (domain.status === "PENDING_DNS" || domain.status === "VERIFYING") && (
 <div className="rounded-lg border border-zinc-200 bg-zinc-50 p-3 text-sm text-zinc-600">
 Publish the DNS records below and press Verify DNS. A domain that isn&apos;t verified within 14 days is removed. You can register it again.
 </div>
 )}

 <DomainActions domainId={domain.id} domain={domain.domain} />

 <div>
 <h2 className="text-sm font-semibold mb-2">DNS Records to Publish</h2>
 {!dnsRecords.length ? (
 <div className="text-sm text-zinc-500">
 No records returned. If you just registered, DNS may still be propagating — try Verify in a few minutes.
 </div>
 ) : (
 <div className="rounded-lg border border-zinc-200 overflow-hidden">
 <table className="w-full text-xs font-mono">
 <thead className="bg-zinc-50 text-zinc-500">
 <tr>
 <th className="text-left px-3 py-2 font-medium">Type</th>
 <th className="text-left px-3 py-2 font-medium">Name</th>
 <th className="text-left px-3 py-2 font-medium">Value</th>
 <th className="text-left px-3 py-2 font-medium">Status</th>
 </tr>
 </thead>
 <tbody>
 {dnsRecords.map((r, i) => (
 <tr key={i} className="border-t border-zinc-200 ">
 <td className="px-3 py-2">{r.type}</td>
 <td className="px-3 py-2 break-all">{r.name}</td>
 <td className="px-3 py-2 break-all">{r.value}</td>
 <td className="px-3 py-2">{r.status ?? "—"}</td>
 </tr>
 ))}
 </tbody>
 </table>
 </div>
 )}
 </div>

 <div>
 <h2 className="text-sm font-semibold mb-2">Sender Mailboxes</h2>
 {!domain.senders?.length ? (
 <div className="text-sm text-zinc-500">No senders yet — add one below to start sending.</div>
 ) : (
 <ul className="rounded-lg border border-zinc-200 divide-y divide-zinc-200 ">
 {domain.senders.map((s: any) => (
 <li key={s.id} className="px-3 py-2 text-sm flex items-center justify-between">
 <div>
 <div className="font-medium">{s.fromName} &lt;{s.fromEmail}&gt;</div>
 <div className="text-xs text-zinc-500">
 Cap {s.sentToday ?? 0}/{s.dailyCap} · {s.status}
 </div>
 </div>
 </li>
 ))}
 </ul>
 )}
 </div>
 </div>
 );
}

import { getColdDomain } from "@/app/actions/cold-email";
import DomainActions from "./DomainActions";

export const dynamic = "force-dynamic";

export default async function DomainDetail({ params }: { params: { id: string } }) {
  let domain: any = null;
  let dnsRecords: any[] = [];
  try {
    const r = await getColdDomain(params.id);
    domain = r.domain;
    dnsRecords = Array.isArray(r.dnsRecords) ? r.dnsRecords : [];
  } catch (err) {
    return (
      <div className="rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-700 dark:border-red-800 dark:bg-red-500/10 dark:text-red-400">
        {(err as Error).message}
      </div>
    );
  }

  const auth = (k: boolean) => (k ? "✓" : "✗");

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold">{domain.domain}</h1>
        <p className="text-sm text-zinc-500 dark:text-zinc-400 mt-1">
          Status: {domain.status} · Cap today {domain.sentToday ?? 0}/{domain.dailyCapCurrent}{" "}
          (target {domain.dailyCapTarget}) · Reputation {Math.round(domain.reputationScore)}
        </p>
        <p className="text-sm mt-1">
          SPF {auth(domain.spfVerified)} · DKIM {auth(domain.dkimVerified)} · DMARC {auth(domain.dmarcVerified)}
        </p>
      </div>

      <DomainActions domainId={domain.id} />

      <div>
        <h2 className="text-sm font-semibold mb-2">DNS Records to Publish</h2>
        {!dnsRecords.length ? (
          <div className="text-sm text-zinc-500">
            No records returned. If you just registered, DNS may still be propagating — try Verify in a few minutes.
          </div>
        ) : (
          <div className="rounded-lg border border-zinc-200 dark:border-zinc-800 overflow-hidden">
            <table className="w-full text-xs font-mono">
              <thead className="bg-zinc-50 dark:bg-zinc-900 text-zinc-500">
                <tr>
                  <th className="text-left px-3 py-2 font-medium">Type</th>
                  <th className="text-left px-3 py-2 font-medium">Name</th>
                  <th className="text-left px-3 py-2 font-medium">Value</th>
                  <th className="text-left px-3 py-2 font-medium">Status</th>
                </tr>
              </thead>
              <tbody>
                {dnsRecords.map((r, i) => (
                  <tr key={i} className="border-t border-zinc-200 dark:border-zinc-800">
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
          <ul className="rounded-lg border border-zinc-200 dark:border-zinc-800 divide-y divide-zinc-200 dark:divide-zinc-800">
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

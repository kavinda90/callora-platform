import Link from "next/link";
import { listColdSequences, listColdDomains } from "@/app/actions/cold-email";

export const dynamic = "force-dynamic";

function StatusPill({ status }: { status: string }) {
  const tone =
    status === "RUNNING"
      ? "bg-emerald-500/10 text-emerald-400"
      : status === "DRAFT"
        ? "bg-zinc-500/10 text-zinc-400"
        : status === "PAUSED"
          ? "bg-amber-500/10 text-amber-400"
          : "bg-zinc-500/10 text-zinc-400";
  return (
    <span className={`text-xs px-2 py-0.5 rounded ${tone}`}>{status}</span>
  );
}

export default async function ColdEmailIndex() {
  let sequences: any[] = [];
  let domains: any[] = [];
  try {
    const [s, d] = await Promise.all([listColdSequences({ limit: 50 }), listColdDomains()]);
    sequences = s.items ?? [];
    domains = d.items ?? [];
  } catch (err) {
    return (
      <div className="rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-700 dark:border-red-800 dark:bg-red-500/10 dark:text-red-400">
        Failed to load cold email data: {(err as Error).message}
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-semibold">Cold Email</h1>
          <p className="text-sm text-zinc-500 dark:text-zinc-400 mt-1">
            Multi-step outbound sequences with AI personalization, deliverability defense, and automated reply handling.
          </p>
        </div>
        <div className="flex gap-2">
          <Link
            href="/cold-email/domains"
            className="text-sm px-3 py-1.5 rounded border border-zinc-300 dark:border-zinc-700 hover:bg-zinc-50 dark:hover:bg-zinc-900"
          >
            Manage Domains
          </Link>
          <Link
            href="/cold-email/sequences/new"
            className="text-sm px-3 py-1.5 rounded bg-indigo-600 text-white hover:bg-indigo-700"
          >
            New Sequence
          </Link>
        </div>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
        <div className="rounded-lg border border-zinc-200 dark:border-zinc-800 p-4">
          <div className="text-xs text-zinc-500 uppercase tracking-wide">Sequences</div>
          <div className="text-2xl font-semibold mt-1">{sequences.length}</div>
        </div>
        <div className="rounded-lg border border-zinc-200 dark:border-zinc-800 p-4">
          <div className="text-xs text-zinc-500 uppercase tracking-wide">Verified Domains</div>
          <div className="text-2xl font-semibold mt-1">
            {domains.filter((d) => d.status === "ACTIVE" || d.status === "WARMING").length}
          </div>
        </div>
        <div className="rounded-lg border border-zinc-200 dark:border-zinc-800 p-4">
          <div className="text-xs text-zinc-500 uppercase tracking-wide">Replies (last 7d)</div>
          <div className="text-2xl font-semibold mt-1">
            {sequences.reduce((acc, s) => acc + (s.totalReplied ?? 0), 0)}
          </div>
        </div>
      </div>

      <div>
        <h2 className="text-sm font-semibold text-zinc-700 dark:text-zinc-300 mb-2">Sequences</h2>
        {!sequences.length ? (
          <div className="rounded-lg border border-dashed border-zinc-300 dark:border-zinc-700 p-6 text-sm text-zinc-500 text-center">
            No sequences yet.{" "}
            <Link href="/cold-email/sequences/new" className="text-indigo-500 hover:underline">
              Create your first sequence
            </Link>
            .
          </div>
        ) : (
          <div className="rounded-lg border border-zinc-200 dark:border-zinc-800 overflow-hidden">
            <table className="w-full text-sm">
              <thead className="bg-zinc-50 dark:bg-zinc-900 text-zinc-500">
                <tr>
                  <th className="text-left px-3 py-2 font-medium">Name</th>
                  <th className="text-left px-3 py-2 font-medium">Status</th>
                  <th className="text-right px-3 py-2 font-medium">Recipients</th>
                  <th className="text-right px-3 py-2 font-medium">Sent</th>
                  <th className="text-right px-3 py-2 font-medium">Opened</th>
                  <th className="text-right px-3 py-2 font-medium">Replied</th>
                </tr>
              </thead>
              <tbody>
                {sequences.map((s) => (
                  <tr
                    key={s.id}
                    className="border-t border-zinc-200 dark:border-zinc-800 hover:bg-zinc-50 dark:hover:bg-zinc-900"
                  >
                    <td className="px-3 py-2">
                      <Link href={`/cold-email/sequences/${s.id}`} className="text-indigo-500 hover:underline">
                        {s.name}
                      </Link>
                    </td>
                    <td className="px-3 py-2">
                      <StatusPill status={s.status} />
                    </td>
                    <td className="px-3 py-2 text-right">{s.totalRecipients}</td>
                    <td className="px-3 py-2 text-right">{s.totalSent}</td>
                    <td className="px-3 py-2 text-right">{s.totalOpened}</td>
                    <td className="px-3 py-2 text-right">{s.totalReplied}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}

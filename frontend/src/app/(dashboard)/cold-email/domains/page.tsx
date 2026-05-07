import Link from "next/link";
import { listColdDomains } from "@/app/actions/cold-email";

export const dynamic = "force-dynamic";

const STATUS_TONE: Record<string, string> = {
  PENDING_DNS: "bg-amber-500/10 text-amber-400",
  VERIFYING: "bg-amber-500/10 text-amber-400",
  WARMING: "bg-blue-500/10 text-blue-400",
  ACTIVE: "bg-emerald-500/10 text-emerald-400",
  COOLDOWN: "bg-orange-500/10 text-orange-400",
  SUSPENDED: "bg-red-500/10 text-red-400",
};

export default async function ColdDomainsPage() {
  let items: any[] = [];
  try {
    const r = await listColdDomains();
    items = r.items ?? [];
  } catch (err) {
    return (
      <div className="rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-700 dark:border-red-800 dark:bg-red-500/10 dark:text-red-400">
        Failed to load: {(err as Error).message}
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-semibold">Sending Domains</h1>
          <p className="text-sm text-zinc-500 dark:text-zinc-400 mt-1">
            Register secondary domains you own. Cold sends will rotate across them — never your primary domain.
          </p>
        </div>
        <Link
          href="/cold-email/domains/new"
          className="text-sm px-3 py-1.5 rounded bg-indigo-600 text-white hover:bg-indigo-700"
        >
          Add Domain
        </Link>
      </div>

      {!items.length ? (
        <div className="rounded-lg border border-dashed border-zinc-300 dark:border-zinc-700 p-6 text-sm text-zinc-500 text-center">
          No domains yet.{" "}
          <Link href="/cold-email/domains/new" className="text-indigo-500 hover:underline">
            Register your first domain
          </Link>
          .
        </div>
      ) : (
        <div className="rounded-lg border border-zinc-200 dark:border-zinc-800 overflow-hidden">
          <table className="w-full text-sm">
            <thead className="bg-zinc-50 dark:bg-zinc-900 text-zinc-500">
              <tr>
                <th className="text-left px-3 py-2 font-medium">Domain</th>
                <th className="text-left px-3 py-2 font-medium">Status</th>
                <th className="text-right px-3 py-2 font-medium">Senders</th>
                <th className="text-right px-3 py-2 font-medium">Cap (today)</th>
                <th className="text-right px-3 py-2 font-medium">Rep score</th>
              </tr>
            </thead>
            <tbody>
              {items.map((d) => (
                <tr
                  key={d.id}
                  className="border-t border-zinc-200 dark:border-zinc-800 hover:bg-zinc-50 dark:hover:bg-zinc-900"
                >
                  <td className="px-3 py-2">
                    <Link href={`/cold-email/domains/${d.id}`} className="text-indigo-500 hover:underline">
                      {d.domain}
                    </Link>
                  </td>
                  <td className="px-3 py-2">
                    <span className={`text-xs px-2 py-0.5 rounded ${STATUS_TONE[d.status] ?? "bg-zinc-500/10 text-zinc-400"}`}>
                      {d.status}
                    </span>
                  </td>
                  <td className="px-3 py-2 text-right">{d._count?.senders ?? 0}</td>
                  <td className="px-3 py-2 text-right">
                    {d.sentToday ?? 0} / {d.dailyCapCurrent}
                  </td>
                  <td className="px-3 py-2 text-right">{Math.round(d.reputationScore)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

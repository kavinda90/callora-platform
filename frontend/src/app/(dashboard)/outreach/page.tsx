import Link from "next/link";
import { listOutreachSequences } from "@/app/actions/outreach";

export const dynamic = "force-dynamic";

export default async function OutreachIndex() {
  let items: any[] = [];
  try {
    const r = await listOutreachSequences();
    items = r.items ?? [];
  } catch (err) {
    return (
      <div className="rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-700 dark:border-red-800 dark:bg-red-500/10 dark:text-red-400">
        {(err as Error).message}
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-semibold">Outreach Sequences</h1>
          <p className="text-sm text-zinc-500 dark:text-zinc-400 mt-1">
            Multi-channel sequences mixing email, AI calls, and waits in one ordered flow.
          </p>
        </div>
        <Link
          href="/outreach/new"
          className="text-sm px-3 py-1.5 rounded bg-indigo-600 text-white hover:bg-indigo-700"
        >
          New Sequence
        </Link>
      </div>

      {!items.length ? (
        <div className="rounded-lg border border-dashed border-zinc-300 dark:border-zinc-700 p-6 text-sm text-zinc-500 text-center">
          No outreach sequences yet.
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
                <th className="text-right px-3 py-2 font-medium">Replied</th>
                <th className="text-right px-3 py-2 font-medium">Booked</th>
              </tr>
            </thead>
            <tbody>
              {items.map((s) => (
                <tr key={s.id} className="border-t border-zinc-200 dark:border-zinc-800 hover:bg-zinc-50 dark:hover:bg-zinc-900">
                  <td className="px-3 py-2">
                    <Link href={`/outreach/${s.id}`} className="text-indigo-500 hover:underline">{s.name}</Link>
                  </td>
                  <td className="px-3 py-2">{s.status}</td>
                  <td className="px-3 py-2 text-right">{s.totalRecipients}</td>
                  <td className="px-3 py-2 text-right">{s.totalSent}</td>
                  <td className="px-3 py-2 text-right">{s.totalReplied}</td>
                  <td className="px-3 py-2 text-right">{s.totalBooked}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

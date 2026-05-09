import Link from "next/link";
import { platformFetch } from "@/lib/platformApi";

type Org = {
  id: string;
  name: string;
  status: string;
  createdAt: string;
  subscription?: { plan?: { tier?: string } };
  _count?: { users?: number; campaigns?: number; leads?: number };
};

export const metadata = {
  title: "Tenants · Callora Admin",
};

const STATUS_COLOR: Record<string, string> = {
  ACTIVE: "bg-success/10 text-success",
  TRIAL: "bg-info/10 text-info",
  TRIALING: "bg-info/10 text-info",
  PAST_DUE: "bg-warning/10 text-warning",
  SUSPENDED: "bg-danger/10 text-danger",
  CANCELED: "bg-ink-100 text-ink-500",
};

export default async function TenantsPage() {
  const orgs = (await platformFetch("/organizations")) as Org[];
  return (
    <div className="max-w-page">
      <div className="flex items-end justify-between mb-8">
        <div>
          <p className="font-mono text-[11px] uppercase tracking-[0.12em] text-ink-500 mb-2">
            Organizations
          </p>
          <h1 className="text-h2 font-bold text-ink-900 mb-1">Tenants</h1>
          <p className="text-ink-600">
            All organizations on the platform — status, plan tier, and usage.
          </p>
        </div>
        <p className="font-mono text-[11px] uppercase tracking-[0.10em] text-ink-500">
          {orgs.length} total
        </p>
      </div>

      <div className="overflow-hidden rounded-xl border border-ink-200 bg-white">
        <table className="w-full text-sm">
          <thead className="bg-ink-50">
            <tr>
              <th className="text-left px-4 py-3 font-mono text-[10px] uppercase tracking-[0.10em] text-ink-500">Name</th>
              <th className="text-left px-4 py-3 font-mono text-[10px] uppercase tracking-[0.10em] text-ink-500">Status</th>
              <th className="text-left px-4 py-3 font-mono text-[10px] uppercase tracking-[0.10em] text-ink-500">Plan</th>
              <th className="text-right px-4 py-3 font-mono text-[10px] uppercase tracking-[0.10em] text-ink-500">Users</th>
              <th className="text-right px-4 py-3 font-mono text-[10px] uppercase tracking-[0.10em] text-ink-500">Campaigns</th>
              <th className="text-right px-4 py-3 font-mono text-[10px] uppercase tracking-[0.10em] text-ink-500">Leads</th>
              <th className="text-left px-4 py-3 font-mono text-[10px] uppercase tracking-[0.10em] text-ink-500">Created</th>
            </tr>
          </thead>
          <tbody>
            {orgs.map((o) => (
              <tr
                key={o.id}
                className="border-t border-ink-100 transition-colors hover:bg-ink-50"
              >
                <td className="px-4 py-3.5">
                  <Link
                    href={`/admin/tenants/${o.id}`}
                    className="font-medium text-ink-900 hover:text-brand-600 transition-colors"
                  >
                    {o.name}
                  </Link>
                </td>
                <td className="px-4 py-3.5">
                  <span
                    className={`inline-flex items-center rounded-full px-2 py-0.5 text-xs font-semibold ${
                      STATUS_COLOR[o.status] || "bg-ink-100 text-ink-600"
                    }`}
                  >
                    {o.status}
                  </span>
                </td>
                <td className="px-4 py-3.5 text-ink-700">
                  {o.subscription?.plan?.tier ?? "—"}
                </td>
                <td className="px-4 py-3.5 text-right text-ink-700 tabular-nums">
                  {o._count?.users ?? 0}
                </td>
                <td className="px-4 py-3.5 text-right text-ink-700 tabular-nums">
                  {o._count?.campaigns ?? 0}
                </td>
                <td className="px-4 py-3.5 text-right text-ink-700 tabular-nums">
                  {o._count?.leads ?? 0}
                </td>
                <td className="px-4 py-3.5 text-ink-500">
                  {new Date(o.createdAt).toLocaleDateString()}
                </td>
              </tr>
            ))}
            {orgs.length === 0 && (
              <tr>
                <td colSpan={7} className="px-4 py-12 text-center text-ink-500">
                  No tenants yet.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}

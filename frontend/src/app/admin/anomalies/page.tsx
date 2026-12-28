import Link from "next/link";
import { platformFetch } from "@/lib/platformApi";
import { unsuspendOrgAction } from "@/app/admin/actions";
import { Button } from "@/components/ui/button";

type Anomaly = {
  id: string;
  organizationId: string | null;
  organization: { id: string; name: string; status: string } | null;
  createdAt: string;
  metadata: Record<string, unknown> | null;
};

export default async function AnomaliesPage() {
  const rows: Anomaly[] = await platformFetch("/risk/anomalies");

  return (
    <div>
      <h1 className="text-3xl font-bold mb-6">Anomaly Alerts</h1>
      <p className="text-ink-500 text-sm mb-4">
        Auto-suspended organisations from risk-engine anomaly detection.
      </p>

      <div className="bg-white rounded-xl overflow-hidden">
        <table className="w-full text-sm">
          <thead className="bg-ink-50 text-ink-700">
            <tr>
              <th className="text-left p-3">When</th>
              <th className="text-left p-3">Organization</th>
              <th className="text-left p-3">Status</th>
              <th className="text-left p-3">Details</th>
              <th className="text-right p-3">Action</th>
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 && (
              <tr>
                <td colSpan={5} className="p-6 text-center text-ink-400">
                  No anomaly events recorded.
                </td>
              </tr>
            )}
            {rows.map((row) => {
              const status = row.organization?.status;
              const isSuspended = status === "SUSPENDED";
              // Lifting a suspension follows the subscription, so the customer can still be closed.
              const isOpen = status === "ACTIVE" || status === "TRIAL";
              return (
                <tr key={row.id} className="border-t border-ink-200 align-top">
                  <td className="p-3 whitespace-nowrap text-ink-700">
                    {new Date(row.createdAt).toLocaleString()}
                  </td>
                  <td className="p-3">
                    {row.organizationId ? (
                      <Link
                        href={`/tenants/${row.organizationId}`}
                        className="text-red-500"
                      >
                        {row.organization?.name ?? row.organizationId.slice(0, 8) + "…"}
                      </Link>
                    ) : (
                      <span className="text-ink-400">—</span>
                    )}
                  </td>
                  <td className="p-3">
                    <span
                      className={
                        isSuspended
                          ? "bg-red-100 text-red-700 px-2 py-0.5 rounded text-xs"
                          : isOpen
                            ? "bg-emerald-100 text-emerald-700 px-2 py-0.5 rounded text-xs"
                            : "bg-amber-100 text-amber-700 px-2 py-0.5 rounded text-xs"
                      }
                    >
                      {row.organization?.status ?? "—"}
                    </span>
                  </td>
                  <td className="p-3 text-xs text-ink-500 max-w-md">
                    {row.metadata ? (
                      <code className="block truncate">{JSON.stringify(row.metadata)}</code>
                    ) : (
                      "—"
                    )}
                  </td>
                  <td className="p-3 text-right">
                    {isSuspended && row.organizationId ? (
                      <form action={unsuspendOrgAction}>
                        <input type="hidden" name="orgId" value={row.organizationId} />
                        <Button type="submit" size="sm">
                          Unsuspend
                        </Button>
                      </form>
                    ) : (
                      <span className="text-ink-400 text-xs">
                        {status === "PAST_DUE"
                          ? "not suspended, payment overdue"
                          : status === "CANCELED"
                            ? "not suspended, subscription cancelled"
                            : "resolved"}
                      </span>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}

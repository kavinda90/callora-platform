import { platformFetch } from "@/lib/platformApi";
import StatusControls from "./StatusControls";
import AdminTools from "./AdminTools";
import BillingModeControl from "./BillingModeControl";

export default async function TenantDetail({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const [org, plans] = await Promise.all([
    platformFetch(`/organizations/${id}`),
    platformFetch(`/plans`),
  ]);
  return (
    <div className="space-y-6">
      <div className="flex items-baseline justify-between">
        <h1 className="text-3xl font-bold">{org.name}</h1>
        <span className="text-ink-500">{org.id}</span>
      </div>

      <div className="grid grid-cols-2 gap-4">
        <div className="bg-white rounded-xl p-4">
          <div className="text-ink-500 text-sm">Status</div>
          <div className="text-xl font-semibold">{org.status}</div>
        </div>
        <div className="bg-white rounded-xl p-4">
          <div className="text-ink-500 text-sm">Plan</div>
          <div className="text-xl font-semibold">
            {org.subscription?.plan?.name ?? "—"}
            <span className="ml-2 text-sm text-ink-500">
              ({org.subscription?.status ?? "no sub"})
            </span>
          </div>
        </div>
      </div>

      <StatusControls orgId={org.id} currentStatus={org.status} plans={plans} currentPlanId={org.subscription?.planId} />

      <BillingModeControl orgId={org.id} currentBillingMode={org.billingMode} />

      <AdminTools orgId={org.id} />

      <section>
        <h2 className="text-xl font-semibold mb-3">Users</h2>
        <div className="bg-white rounded-xl overflow-hidden">
          <table className="w-full text-sm">
            <thead className="bg-ink-50"><tr>
              <th className="text-left p-3">Email</th>
              <th className="text-left p-3">Name</th>
              <th className="text-left p-3">Role</th>
            </tr></thead>
            <tbody>
              {org.users.map((u: any) => (
                <tr key={u.id} className="border-t border-ink-200">
                  <td className="p-3">{u.email}</td>
                  <td className="p-3">{u.name}</td>
                  <td className="p-3">{u.role}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <section>
        <h2 className="text-xl font-semibold mb-3">Recent Usage</h2>
        <div className="bg-white rounded-xl p-4">
          {org.usage.length === 0 ? (
            <p className="text-ink-500">No usage recorded.</p>
          ) : (
            <table className="w-full text-sm">
              <thead><tr>
                <th className="text-left">Period</th>
                <th className="text-right">Calls</th>
                <th className="text-right">Leads</th>
                <th className="text-right">AI Tokens</th>
              </tr></thead>
              <tbody>
                {org.usage.map((u: any) => (
                  <tr key={u.id} className="border-t border-ink-200">
                    <td>{new Date(u.periodStart).toLocaleDateString()}</td>
                    <td className="text-right">{u.callsMade}</td>
                    <td className="text-right">{u.leadsScraped}</td>
                    <td className="text-right">{u.aiTokens}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </section>
    </div>
  );
}

import { platformFetch } from "@/lib/platformApi";

const limit = (n: number | null) => (n === null ? "No limit" : n.toLocaleString("en-US"));

export default async function PlansPage() {
  const plans: any[] = await platformFetch("/plans");
  return (
    <div>
      <h1 className="text-3xl font-bold mb-6">Plans</h1>
      <div className="bg-white rounded-xl overflow-hidden">
        <table className="w-full text-sm">
          <thead className="bg-ink-50">
            <tr>
              <th className="text-left p-3">Tier</th>
              <th className="text-left p-3">Name</th>
              <th className="text-right p-3">Price</th>
              <th className="text-right p-3">Call Quota</th>
              <th className="text-right p-3">Lead Quota</th>
              <th className="text-right p-3">Seats</th>
              <th className="text-right p-3">Lead searches</th>
              <th className="text-right p-3">AI tokens</th>
              <th className="text-right p-3">Emails</th>
              <th className="text-left p-3">Stripe Price ID</th>
            </tr>
          </thead>
          <tbody>
            {plans.map((p) => (
              <tr key={p.id} className="border-t border-ink-200">
                <td className="p-3 font-semibold">{p.tier}</td>
                <td className="p-3">{p.name}</td>
                <td className="p-3 text-right">${(p.priceCents / 100).toFixed(2)}</td>
                <td className="p-3 text-right">{p.monthlyCallQuota}</td>
                <td className="p-3 text-right">{p.monthlyLeadQuota}</td>
                <td className="p-3 text-right">{p.seatLimit}</td>
                {/* A search counts as 20 places. */}
                <td className="p-3 text-right">{limit(p.maxPlacesPerMonth === null ? null : Math.ceil(p.maxPlacesPerMonth / 20))}</td>
                <td className="p-3 text-right">{limit(p.maxGeminiTokensPerMonth)}</td>
                <td className="p-3 text-right">{limit(p.maxEmailsPerMonth)}</td>
                <td className="p-3 text-ink-500">{p.stripePriceId}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="text-ink-400 text-sm mt-3">
        Plan editing requires super-admin; use <code>PUT /api/platform/plans/:tier</code> or the API client.
      </p>
    </div>
  );
}

import Link from "next/link";
import { platformFetch } from "@/lib/platformApi";
import { updateSpendCapAction } from "@/app/admin/actions";
import { Button } from "@/components/ui/button";

type Props = {
  searchParams: Promise<{ orgId?: string }>;
};

type SpendCap = {
  id: string;
  organizationId: string;
  dailyCapCents: number;
  monthlyCapCents: number;
  currentDayCents: number;
  currentMonthCents: number;
  lastDayResetAt: string;
  lastMonthResetAt: string;
} | null;

export default async function SpendCapsPage({ searchParams }: Props) {
  const params = await searchParams;
  const orgId = params.orgId?.trim() || "";

  let result:
    | { organization: { id: string; name: string }; spendCap: SpendCap }
    | null = null;
  let loadError: string | null = null;
  if (orgId) {
    try {
      result = await platformFetch(`/spend-cap/${encodeURIComponent(orgId)}`);
    } catch (err: any) {
      loadError = err?.message || "Failed to load";
    }
  }

  return (
    <div>
      <h1 className="text-3xl font-bold mb-6">Spend Cap Overrides</h1>

      <form
        action="/admin/spend-caps"
        method="get"
        className="mb-6 bg-white rounded-xl p-4 flex gap-2 items-end"
      >
        <label className="text-sm flex-1">
          <span className="block text-ink-500 mb-1">Organization ID</span>
          <input
            name="orgId"
            defaultValue={orgId}
            placeholder="cuid"
            className="bg-ink-50 border border-ink-200 rounded px-2 py-1 text-sm w-full"
          />
        </label>
        <Button type="submit">
          Load
        </Button>
        {orgId && (
          <Link href="/admin/spend-caps" className="text-ink-500 hover:text-ink-900 text-sm">
            Clear
          </Link>
        )}
      </form>

      {loadError && (
        <div className="bg-red-50 border border-red-200 text-red-700 p-4 rounded mb-6">
          {loadError}
        </div>
      )}

      {result && (
        <div className="bg-white rounded-xl p-6 space-y-6 max-w-2xl">
          <div>
            <div className="text-xs text-ink-400 uppercase">Organization</div>
            <div className="text-lg font-semibold">{result.organization.name}</div>
            <div className="text-xs text-ink-400 font-mono">{result.organization.id}</div>
          </div>

          {result.spendCap && (
            <div className="grid grid-cols-2 gap-4 text-sm">
              <div>
                <div className="text-ink-500">Current Day</div>
                <div className="text-lg">
                  ${(result.spendCap.currentDayCents / 100).toFixed(2)}
                </div>
              </div>
              <div>
                <div className="text-ink-500">Current Month</div>
                <div className="text-lg">
                  ${(result.spendCap.currentMonthCents / 100).toFixed(2)}
                </div>
              </div>
            </div>
          )}

          <form action={updateSpendCapAction} className="space-y-4">
            <input type="hidden" name="orgId" value={result.organization.id} />
            <label className="block text-sm">
              <span className="block text-ink-500 mb-1">
                Daily Cap (cents)
              </span>
              <input
                name="dailyCapCents"
                type="number"
                min="-1"
                defaultValue={result.spendCap?.dailyCapCents ?? -1}
                className="bg-ink-50 border border-ink-200 rounded px-2 py-1 text-sm w-full"
              />
            </label>
            <label className="block text-sm">
              <span className="block text-ink-500 mb-1">
                Monthly Cap (cents)
              </span>
              <input
                name="monthlyCapCents"
                type="number"
                min="-1"
                defaultValue={result.spendCap?.monthlyCapCents ?? -1}
                className="bg-ink-50 border border-ink-200 rounded px-2 py-1 text-sm w-full"
              />
            </label>
            <p className="text-sm text-ink-500">
              -1 means the plan&apos;s standard cap: 15000 a day and 150000 a month for Pro, 10000 and 100000 for
              the others. 0 stops all spending.
            </p>
            <Button type="submit">
              Save Spend Cap
            </Button>
          </form>
        </div>
      )}
    </div>
  );
}

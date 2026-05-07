import { platformFetch } from "@/lib/platformApi";
import ConcurrencyEditor from "./ConcurrencyEditor";

export const dynamic = "force-dynamic";

export default async function ConcurrencyPage() {
  let items: any[] = [];
  let error: string | null = null;
  try {
    const r = await platformFetch("/concurrency");
    items = r.items ?? [];
  } catch (err) {
    error = (err as Error).message;
  }
  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold">Tenant concurrency</h1>
        <p className="text-sm text-zinc-500 mt-1">Per-tenant call/email worker slot caps + active noisy-neighbor throttles. Bump caps for paying tenants; clear stuck throttles here.</p>
      </div>
      {error && <div className="text-sm text-red-500">{error}</div>}
      <ConcurrencyEditor initial={items} />
    </div>
  );
}

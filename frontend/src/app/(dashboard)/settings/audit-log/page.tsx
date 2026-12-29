import { unstable_rethrow } from "next/navigation";
import { fetchWithAuth } from "@/lib/api";
import { Button } from "@/components/ui/button";

/** What the row says about the change. Sandbox mode has `enabled` instead of a diff. */
function details(metadata: AuditRow["metadata"]): string {
 if (metadata?.diff) return JSON.stringify(metadata.diff);
 if (typeof metadata?.enabled === "boolean") return metadata.enabled ? "Switched on" : "Switched off";
 return "";
}

interface AuditRow {
 id: string;
 actorType: string;
 actorId: string;
 action: string;
 entity: string | null;
 entityId: string | null;
 metadata: { diff?: unknown; enabled?: unknown; byOperator?: unknown } | null;
 createdAt: string;
}

/**
 * /settings/audit-log — paginated tenant audit-log viewer. Org-scoped via
 * the backend's `targetOrganizationId` filter, so users only see actions
 * affecting their own organisation.
 */
export default async function AuditLogPage({
 searchParams,
}: {
 searchParams: Promise<Record<string, string | undefined>>;
}) {
 const { cursor, entity, action } = await searchParams;

 const qs = new URLSearchParams();
 qs.set("limit", "50");
 if (cursor) qs.set("cursor", cursor);
 if (entity) qs.set("entity", entity);
 if (action) qs.set("action", action);

 let data: { items: AuditRow[]; nextCursor: string | null } = {
 items: [],
 nextCursor: null,
 };
 let error: string | null = null;
 try {
 data = await fetchWithAuth(`/audit-log?${qs.toString()}`);
 } catch (err: any) {
  unstable_rethrow(err);
 error = err?.message ?? "Failed to load audit log";
 }

 return (
 <div className="mt-3 space-y-4">
 <div>
 <h1 className="text-2xl font-bold text-ink-900 ">
 Audit log
 </h1>
 <p className="mt-1 text-sm text-ink-700">
 Every mutation (create / update / delete / status change) on your
 organisation's data, in reverse chronological order.
 </p>
 </div>

 <form method="GET" className="flex gap-2">
 <input
 name="entity"
 defaultValue={entity ?? ""}
 placeholder="Entity (Lead, Contact, …)"
 className="rounded-md border px-3 py-2 text-sm "
 />
 <input
 name="action"
 defaultValue={action ?? ""}
 placeholder="Action contains…"
 className="rounded-md border px-3 py-2 text-sm "
 />
 <Button type="submit">
 Filter
 </Button>
 </form>

 {error && <p className="text-sm text-red-600">{error}</p>}

 <div className="overflow-x-auto rounded-xl border bg-white ">
 <table className="w-full text-left text-sm">
 <thead className="bg-ink-50 ">
 <tr>
 <th className="px-3 py-2">When</th>
 <th className="px-3 py-2">Actor</th>
 <th className="px-3 py-2">Action</th>
 <th className="px-3 py-2">Target</th>
 <th className="px-3 py-2">Details</th>
 </tr>
 </thead>
 <tbody>
 {data.items.length === 0 && !error && (
 <tr>
 <td colSpan={5} className="px-3 py-6 text-center text-ink-500">
 No audit-log entries.
 </td>
 </tr>
 )}
 {data.items.map((r) => (
 <tr
 key={r.id}
 className="border-t border-ink-100 "
 >
 <td className="px-3 py-2 whitespace-nowrap">
 {new Date(r.createdAt).toLocaleString()}
 </td>
 <td className="px-3 py-2">
 <span className="rounded bg-ink-100 px-2 py-0.5 text-xs font-mono ">
 {r.actorType}
 </span>{" "}
 <span className="font-mono text-xs">{r.actorId}</span>
 {r.metadata?.byOperator === true && (
 <span className="mt-1 block text-xs font-medium text-ink-900">Callora support, signed in as this user</span>
 )}
 </td>
 <td className="px-3 py-2 font-medium">{r.action}</td>
 <td className="px-3 py-2 font-mono text-xs">
 {r.entity ?? "-"}
 {r.entityId ? `:${r.entityId.slice(0, 8)}…` : ""}
 </td>
 <td className="px-3 py-2 font-mono text-xs">
 {details(r.metadata)}
 </td>
 </tr>
 ))}
 </tbody>
 </table>
 </div>

 {data.nextCursor && (
 <div>
 <a
 href={`?cursor=${data.nextCursor}${
 entity ? `&entity=${encodeURIComponent(entity)}` : ""
 }${action ? `&action=${encodeURIComponent(action)}` : ""}`}
 className="rounded-md border px-4 py-2 text-sm "
 >
 Next page →
 </a>
 </div>
 )}
 </div>
 );
}

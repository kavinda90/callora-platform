"use client";
import { useTransition } from "react";
import { useRouter } from "next/navigation";
import {
 patchGhlConnection,
 deleteGhlConnection,
} from "@/app/actions/ghl";
import { Button } from "@/components/ui/button";

interface Connection {
 id: string;
 ghlLocationId: string;
 ghlCompanyId: string | null;
 status: string;
 installedByEmail: string | null;
 syncContactsIn: boolean;
 syncCallLogsOut: boolean;
 syncBookingsOut: boolean;
 lastSyncedAt: string | null;
 errorMessage: string | null;
 fieldMapJson: { defaultCalendarId?: string | null } | null;
 createdAt: string;
}

export default function GhlConnectionCard({
 initial,
 calendars,
}: {
 initial: Connection | null;
 calendars: Array<{ id: string; name: string }>;
}) {
 const router = useRouter();
 const [pending, start] = useTransition();

 function toggle(field: keyof Pick<Connection, "syncContactsIn" | "syncCallLogsOut" | "syncBookingsOut">, value: boolean) {
 start(async () => {
 await patchGhlConnection({ [field]: value });
 router.refresh();
 });
 }

 function setCalendar(id: string) {
 start(async () => {
 await patchGhlConnection({ defaultCalendarId: id || null });
 router.refresh();
 });
 }

 function disconnect() {
 if (!confirm("Disconnect GoHighLevel? Future calls will not push to GHL.")) return;
 start(async () => {
 await deleteGhlConnection();
 router.refresh();
 });
 }

 if (!initial) {
 return (
 <div className="rounded-lg border border-zinc-200 p-6 space-y-3">
 <p className="text-sm font-semibold">Coming soon</p>
 <p className="text-sm text-zinc-600 ">
 You can&apos;t connect GoHighLevel yet. We&apos;re finishing it, and you&apos;ll be able to connect your account here.
 </p>
 </div>
 );
 }

 const currentCal = initial.fieldMapJson?.defaultCalendarId ?? "";

 return (
 <div className="rounded-lg border border-zinc-200 p-4 space-y-4">
 <div className="flex items-center justify-between">
 <div>
 <div className="text-sm">
 <span className="font-mono text-xs">{initial.ghlLocationId}</span>
 <span className={`ml-2 px-1.5 py-0.5 rounded text-xs ${initial.status === "ACTIVE" ? "bg-emerald-100 text-emerald-700 " : "bg-red-100 text-red-700"}`}>{initial.status}</span>
 </div>
 {initial.lastSyncedAt && (
 <div className="text-xs text-zinc-500 mt-1">Last synced {new Date(initial.lastSyncedAt).toLocaleString()}</div>
 )}
 {initial.errorMessage && <div className="text-xs text-red-500 mt-1">{initial.errorMessage}</div>}
 </div>
 <Button onClick={disconnect} disabled={pending} variant="link" size="sm" className="h-auto p-0">Disconnect</Button>
 </div>

 <div className="space-y-2 border-t border-zinc-200 pt-4">
 <h3 className="text-sm font-semibold">Sync direction</h3>
 {[
 { key: "syncContactsIn", label: "Mirror GHL contacts into Callora as Leads" },
 { key: "syncCallLogsOut", label: "Push every Callora call summary back as a GHL contact note" },
 { key: "syncBookingsOut", label: "Push mid-call bookings into GHL calendar appointments" },
 ].map((row) => {
 const k = row.key as "syncContactsIn" | "syncCallLogsOut" | "syncBookingsOut";
 return (
 <label key={k} className="flex items-center gap-3 text-sm cursor-pointer">
 <input
 type="checkbox"
 checked={initial[k]}
 onChange={(e) => toggle(k, e.target.checked)}
 disabled={pending}
 className="w-4 h-4"
 />
 <span>{row.label}</span>
 </label>
 );
 })}
 </div>

 <div className="border-t border-zinc-200 pt-4 space-y-2">
 <h3 className="text-sm font-semibold">Default GHL calendar (for booking push)</h3>
 {!calendars.length ? (
 <div className="text-xs text-zinc-500">No calendars returned from GHL.</div>
 ) : (
 <select
 value={currentCal ?? ""}
 onChange={(e) => setCalendar(e.target.value)}
 disabled={pending}
 className="text-sm rounded border border-zinc-300 bg-transparent px-2 py-1"
 >
 <option value="">— none (skip booking push) —</option>
 {calendars.map((c) => (
 <option key={c.id} value={c.id}>{c.name}</option>
 ))}
 </select>
 )}
 </div>
 </div>
 );
}

"use client";

import { unstable_rethrow } from "next/navigation";
import { useState, useTransition } from "react";
import {
 TenantWebhook,
 createWebhook,
 deleteWebhook,
 getZapierTriggerUrl,
 testWebhook,
 rotateWebhookSecret,
 updateWebhook,
} from "@/app/actions/webhooks";
import { Button } from "@/components/ui/button";

const EVENTS = [
 "LEAD_QUALIFIED",
 "CALL_COMPLETED",
 "DEAL_WON",
 "CAMPAIGN_COMPLETED",
 "EMAIL_OPENED",
 "EMAIL_CLICKED",
];

const UNKNOWN = "If you don't know this address, pause or delete it.";

/** Who chose the address, and whether they may still do so. */
function SetUpBy({ by }: { by: TenantWebhook["setUpBy"] }) {
 if (by === undefined) return null;
 if (!by) return <p className="mt-1 whitespace-normal text-xs text-ink-500">Not recorded who set this up. {UNKNOWN}</p>;
 if (by.kind === "zapier") {
 return by.old ? (
 <p className="mt-1 whitespace-normal text-xs font-medium text-amber-700">
 Set up through Zapier before an admin left or lost admin access. {UNKNOWN}
 </p>
 ) : (
 <p className="mt-1 text-xs text-ink-500">Set up through Zapier</p>
 );
 }
 if (by.kind === "callora") return <p className="mt-1 text-xs text-ink-500">Set up by Callora support</p>;
 return by.admin ? (
 <p className="mt-1 text-xs text-ink-500">Set up by {by.name}</p>
 ) : (
 <p className="mt-1 whitespace-normal text-xs font-medium text-amber-700">
 Set up by {by.name}, who is no longer an admin. {UNKNOWN}
 </p>
 );
}

export default function WebhooksClient({
 initial,
 error,
}: {
 initial: TenantWebhook[];
 error: string | null;
}) {
 const [webhooks, setWebhooks] = useState<TenantWebhook[]>(initial);
 const [showCreate, setShowCreate] = useState(false);
 const [url, setUrl] = useState("");
 const [selectedEvents, setSelectedEvents] = useState<string[]>([]);
 const [revealedSecret, setRevealedSecret] = useState<string | null>(null);
 const [busy, startTransition] = useTransition();
 const [zapier, setZapier] = useState<string | null>(null);
 const [zapierFailed, setZapierFailed] = useState(false);

 function showZapier() {
 startTransition(async () => {
 const address = await getZapierTriggerUrl().catch(() => null);
 setZapier(address);
 setZapierFailed(!address);
 });
 }

 function toggleEvent(ev: string) {
 setSelectedEvents((s) => (s.includes(ev) ? s.filter((x) => x !== ev) : [...s, ev]));
 }

 async function onCreate(e: React.FormEvent) {
 e.preventDefault();
 if (!url || selectedEvents.length === 0) return;
 startTransition(async () => {
 try {
 const created = await createWebhook({ url, events: selectedEvents });
 setWebhooks((w) => [created, ...w]);
 setRevealedSecret(created.secret);
 setUrl("");
 setSelectedEvents([]);
 setShowCreate(false);
 } catch (err: any) {
 unstable_rethrow(err);
 alert(err.message);
 }
 });
 }

 async function onDelete(id: string) {
 if (!confirm("Delete this webhook? In-flight deliveries will fail.")) return;
 startTransition(async () => {
 await deleteWebhook(id);
 setWebhooks((w) => w.filter((x) => x.id !== id));
 });
 }

 async function onToggleActive(wh: TenantWebhook) {
 startTransition(async () => {
 await updateWebhook(wh.id, { active: !wh.active });
 setWebhooks((all) =>
 all.map((x) => (x.id === wh.id ? { ...x, active: !wh.active } : x))
 );
 });
 }

 async function onTest(id: string) {
 startTransition(async () => {
 try {
 const result = await testWebhook(id);
 alert(result?.explanation ?? "Test ping queued. Check the deliveries page in a few seconds.");
 } catch (err: any) {
 unstable_rethrow(err);
 alert(err.message);
 }
 });
 }

 async function onRotate(id: string) {
 if (!confirm("Rotate the signing secret? In-flight deliveries will keep using the old secret.")) return;
 startTransition(async () => {
 const { secret } = await rotateWebhookSecret(id);
 setRevealedSecret(secret);
 });
 }

 return (
 <div className="space-y-6 p-6">
 <div className="flex items-center justify-between">
 <div>
 <h1 className="text-2xl font-bold text-ink-900 ">Webhooks</h1>
 <p className="text-sm text-ink-500">
 Send real-time event notifications to your own URLs.
 </p>
 </div>
 <Button onClick={() => setShowCreate((s) => !s)}>
 {showCreate ? "Cancel" : "Add Webhook"}
 </Button>
 </div>

 {error && (
 <div className="rounded-xl bg-red-100 px-4 py-3 text-sm text-red-700">{error}</div>
 )}

 {revealedSecret && (
 <div className="rounded-xl border border-amber-300 bg-amber-50 p-4 text-sm ">
 <p className="font-semibold text-amber-900 ">
 Save this signing secret now — we will not show it again.
 </p>
 <pre className="mt-2 overflow-x-auto rounded bg-white p-3 font-mono text-xs">
 {revealedSecret}
 </pre>
 <Button
 variant="secondary"
 size="sm"
 className="mt-2"
 onClick={() => {
 navigator.clipboard.writeText(revealedSecret);
 }}
 >
 Copy
 </Button>
 <Button
 variant="secondary"
 size="sm"
 className="ml-2 mt-2"
 onClick={() => setRevealedSecret(null)}
 >
 I&apos;ve saved it
 </Button>
 </div>
 )}

 {showCreate && (
 <form onSubmit={onCreate} className="space-y-4 rounded-xl border bg-white p-4 ">
 <div>
 <label className="mb-1 block text-sm font-medium">Webhook URL (https)</label>
 <input
 type="url"
 required
 value={url}
 onChange={(e) => setUrl(e.target.value)}
 className="h-10 w-full rounded border px-3 text-sm"
 placeholder="https://your-app.example.com/callora-webhook"
 />
 </div>
 <div>
 <label className="mb-1 block text-sm font-medium">Events</label>
 <div className="grid grid-cols-2 gap-2">
 {EVENTS.map((ev) => (
 <label key={ev} className="flex items-center gap-2 text-sm">
 <input
 type="checkbox"
 checked={selectedEvents.includes(ev)}
 onChange={() => toggleEvent(ev)}
 />
 <code>{ev}</code>
 </label>
 ))}
 </div>
 </div>
 <Button type="submit" disabled={busy}>
 Create
 </Button>
 </form>
 )}

 <div className="overflow-hidden rounded-xl border bg-white ">
 <table className="min-w-full text-sm">
 <thead className="bg-ink-50 ">
 <tr>
 <th className="p-3 text-left">URL</th>
 <th className="p-3 text-left">Events</th>
 <th className="p-3 text-left">Active</th>
 <th className="p-3 text-right">Actions</th>
 </tr>
 </thead>
 <tbody>
 {webhooks.length === 0 && (
 <tr>
 <td className="p-6 text-center text-ink-400" colSpan={4}>
 No webhooks yet.
 </td>
 </tr>
 )}
 {webhooks.map((wh) => (
 <tr key={wh.id} className="border-t">
 <td className="max-w-xs truncate p-3">
 <a className="text-red-500 underline" href={`/settings/webhooks/${wh.id}`}>
 {wh.url}
 </a>
 <SetUpBy by={wh.setUpBy} />
 </td>
 <td className="p-3">
 <div className="flex flex-wrap gap-1">
 {wh.events.map((ev) => (
 <span key={ev} className="rounded bg-ink-100 px-2 py-0.5 text-xs">
 {ev}
 </span>
 ))}
 </div>
 </td>
 <td className="p-3">
 <Button
 onClick={() => onToggleActive(wh)}
 variant="ghost"
 size="sm"
 className={
 wh.active ? "bg-emerald-50 text-emerald-700 hover:bg-emerald-100" : "bg-ink-100 text-ink-700 hover:bg-ink-200"
 }
 >
 {wh.active ? "Active" : "Paused"}
 </Button>
 </td>
 <td className="p-3 text-right space-x-2">
 <Button variant="link" size="sm" onClick={() => onTest(wh.id)}>
 Test
 </Button>
 <Button variant="link" size="sm" className="text-amber-600" onClick={() => onRotate(wh.id)}>
 Rotate secret
 </Button>
 <Button variant="link" size="sm" className="text-red-600" onClick={() => onDelete(wh.id)}>
 Delete
 </Button>
 </td>
 </tr>
 ))}
 </tbody>
 </table>
 </div>

 <div className="rounded-xl border bg-white p-4 text-sm">
 <h2 className="font-semibold text-ink-900">Zapier</h2>
 <p className="mt-1 text-ink-500">
 With this address, Zapier can add and remove webhooks for your account. Keep it secret, like a password. When an admin leaves the
 team or loses admin access, you get a new one, and your Zaps need it to add or remove webhooks.
 </p>
 {zapier ? (
 <pre className="mt-2 overflow-x-auto rounded bg-ink-50 p-3 font-mono text-xs">{zapier}</pre>
 ) : (
 <Button variant="secondary" size="sm" className="mt-2" onClick={showZapier} disabled={busy}>
 Show address
 </Button>
 )}
 {zapierFailed && (
 <p role="alert" className="mt-2 text-red-700">
 We couldn&apos;t show the address. Only admins can see it. Please try again.
 </p>
 )}
 </div>
 </div>
 );
}

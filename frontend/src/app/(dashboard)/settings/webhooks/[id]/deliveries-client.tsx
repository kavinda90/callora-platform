"use client";

import { unstable_rethrow } from "next/navigation";
import { useState, useTransition } from "react";
import {
 TenantWebhook,
 WebhookDelivery,
 redeliverWebhookDelivery,
} from "@/app/actions/webhooks";
import { Button } from "@/components/ui/button";

export default function DeliveriesClient({
 webhook,
 initialDeliveries,
}: {
 webhook: TenantWebhook;
 initialDeliveries: { items: WebhookDelivery[]; nextCursor: string | null };
}) {
 const [items, setItems] = useState<WebhookDelivery[]>(initialDeliveries.items);
 const [busy, startTransition] = useTransition();

 function onRedeliver(deliveryId: string) {
 startTransition(async () => {
 try {
 const result = await redeliverWebhookDelivery(webhook.id, deliveryId);
 alert(result?.explanation ?? "Redelivery queued.");
 } catch (err: any) {
 unstable_rethrow(err);
 alert(err.message);
 }
 });
 }

 return (
 <div className="space-y-6 p-6">
 <div>
 <h1 className="text-2xl font-bold text-ink-900 ">{webhook.url}</h1>
 <p className="text-sm text-ink-500">
 Subscribed events: {webhook.events.join(", ")}
 </p>
 </div>
 <div className="overflow-hidden rounded-xl border bg-white ">
 <table className="min-w-full text-sm">
 <thead className="bg-ink-50 ">
 <tr>
 <th className="p-3 text-left">Event</th>
 <th className="p-3 text-left">Status</th>
 <th className="p-3 text-left">Code</th>
 <th className="p-3 text-left">Attempts</th>
 <th className="p-3 text-left">When</th>
 <th className="p-3 text-right">Actions</th>
 </tr>
 </thead>
 <tbody>
 {items.length === 0 && (
 <tr>
 <td colSpan={6} className="p-6 text-center text-ink-400">
 No deliveries yet.
 </td>
 </tr>
 )}
 {items.map((d) => (
 <tr key={d.id} className="border-t">
 <td className="p-3">{d.event}</td>
 <td className="p-3">
 <span
 className={
 d.status === "SUCCESS"
 ? "text-emerald-700"
 : d.status === "FAILED"
 ? "text-red-700"
 : "text-ink-700"
 }
 >
 {d.status}
 </span>
 </td>
 <td className="p-3">{d.responseCode ?? "-"}</td>
 <td className="p-3">{d.attempts}</td>
 <td className="p-3 text-xs text-ink-500">
 {new Date(d.createdAt).toLocaleString()}
 </td>
 <td className="p-3 text-right">
 {d.status === "FAILED" && (
 <Button
 onClick={() => onRedeliver(d.id)}
 disabled={busy}
 variant="link"
 size="sm"
 >
 Redeliver
 </Button>
 )}
 </td>
 </tr>
 ))}
 </tbody>
 </table>
 </div>
 </div>
 );
}

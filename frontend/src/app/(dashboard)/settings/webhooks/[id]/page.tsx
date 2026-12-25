import { getWebhook, listDeliveries } from "@/app/actions/webhooks";
import DeliveriesClient from "./deliveries-client";

export const dynamic = "force-dynamic";

export default async function WebhookDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const [webhook, deliveries] = await Promise.all([
    getWebhook(id),
    listDeliveries(id),
  ]);
  return <DeliveriesClient webhook={webhook} initialDeliveries={deliveries} />;
}

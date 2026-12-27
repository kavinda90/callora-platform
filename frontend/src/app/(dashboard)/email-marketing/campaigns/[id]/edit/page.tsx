import type { ComponentProps } from "react";
import { notFound, redirect } from "next/navigation";
import { getCampaign, listLists, listTemplates } from "@/app/actions/email-marketing";
import { CampaignWizard } from "../../new/wizard";

type Lists = ComponentProps<typeof CampaignWizard>["lists"];

export const dynamic = "force-dynamic";

export default async function EditCampaignPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  // Without the lists, saving could drop the campaign's own, so a failure shows the error page.
  const [campaign, lists, templates] = await Promise.all([getCampaign(id), listLists({ limit: 200 }), listTemplates()]);
  if (!campaign) notFound();
  if (campaign.status === "SENDING" || campaign.status === "SENT" || campaign.status === "FAILED") {
    redirect(`/email-marketing/campaigns/${id}`);
  }
  // Its own lists too, when there are more than one page of them.
  const shown: { id: string }[] = lists.items ?? [];
  const own: { id: string; deletedAt: string | null }[] = campaign.recipientLists.map((r: { list: unknown }) => r.list);
  const missing = own.filter((l) => !l.deletedAt && !shown.some((s) => s.id === l.id));
  // No key that a save changes: the page is rendered again after it, and the wizard would start over.
  return <CampaignWizard campaign={campaign} lists={[...missing, ...shown] as Lists} templates={templates.items ?? []} />;
}

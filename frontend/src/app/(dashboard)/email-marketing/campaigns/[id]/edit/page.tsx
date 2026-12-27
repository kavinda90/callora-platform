import { notFound, redirect } from "next/navigation";
import { getCampaign, listLists, listTemplates } from "@/app/actions/email-marketing";
import { CampaignWizard } from "../../new/wizard";

export const dynamic = "force-dynamic";

export default async function EditCampaignPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  // Without the lists, saving could drop the campaign's own, so a failure shows the error page.
  const [campaign, lists, templates] = await Promise.all([getCampaign(id), listLists({ limit: 200 }), listTemplates()]);
  if (!campaign) notFound();
  if (campaign.status === "SENDING" || campaign.status === "SENT" || campaign.status === "FAILED") {
    redirect(`/email-marketing/campaigns/${id}`);
  }
  return <CampaignWizard key={campaign.updatedAt} campaign={campaign} lists={lists.items ?? []} templates={templates.items ?? []} />;
}

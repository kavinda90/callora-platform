import { notFound, unstable_rethrow } from "next/navigation";
import {
  getCampaign,
  getCampaignAnalytics,
} from "@/app/actions/email-marketing";
import { CampaignDetailClient } from "./client";

export const dynamic = "force-dynamic";

export default async function CampaignDetailPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  let campaign: any = null;
  let analytics: any = null;
  try {
    [campaign, analytics] = await Promise.all([
      getCampaign(id),
      getCampaignAnalytics(id),
    ]);
  } catch (err) {
    unstable_rethrow(err);
    console.error("Campaign detail:", err);
  }
  if (!campaign) notFound();

  return <CampaignDetailClient campaign={campaign} analytics={analytics} />;
}

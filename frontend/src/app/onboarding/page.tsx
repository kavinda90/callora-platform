import { redirect } from "next/navigation";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { getOnboardingStatus } from "@/app/actions/onboarding";
import OnboardingWizard from "./wizard";

interface PageProps {
  searchParams: Promise<{ step?: string }>;
}

export default async function OnboardingPage(_props: PageProps) {
  const session = await getServerSession(authOptions);
  if (!session) redirect("/login");

  let status: Awaited<ReturnType<typeof getOnboardingStatus>> | null = null;
  try {
    status = await getOnboardingStatus();
  } catch {
    // Backend hiccup — fall through to a usable default. The dashboard
    // checklist will surface anything that's actually outstanding.
  }

  if (status && !status.emailVerified) {
    redirect("/verify-email-pending");
  }
  if (status?.provisioningStatus === "READY") {
    redirect("/dashboard");
  }

  return (
    <OnboardingWizard
      initialStep={1}
      userEmail={session.user?.email ?? null}
      userName={session.user?.name ?? null}
      initial={{
        aiCallerName: status?.aiCallerName ?? "Alex",
        aiCallerCompany: status?.aiCallerCompany ?? "",
        aiSystemPrompt: status?.aiSystemPrompt ?? "",
        provisioningStatus: status?.provisioningStatus ?? "PENDING",
        phoneNumberE164: status?.phoneNumberE164 ?? null,
      }}
    />
  );
}

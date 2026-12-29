import { redirect, unstable_rethrow } from "next/navigation";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { getOnboardingStatus } from "@/app/actions/onboarding";
import { ErrorReports } from "@/components/error-reports";
import OnboardingWizard from "./wizard";

interface PageProps {
  searchParams: Promise<{ step?: string }>;
}

export default async function OnboardingPage(_props: PageProps) {
  const session = await getServerSession(authOptions);
  if (!session) redirect("/login");

  let status: Awaited<ReturnType<typeof getOnboardingStatus>>;
  try {
    status = await getOnboardingStatus();
  } catch (err) {
    unstable_rethrow(err);
    // No answer from the API: the dashboard handles that, the wizard doesn't open.
    redirect("/dashboard");
  }

  if (!status.emailVerified) {
    redirect("/verify-email-pending");
  }
  if (status.onboardingStep === "complete") {
    redirect("/dashboard");
  }

  return (
    <>
      <ErrorReports />
      <OnboardingWizard
        initialStep={1}
        userEmail={session.user?.email ?? null}
        userName={session.user?.name ?? null}
        initial={{
          aiCallerName: status.aiCallerName ?? "Alex",
          aiCallerCompany: status.aiCallerCompany ?? "",
          aiSystemPrompt: status.aiSystemPrompt ?? "",
          provisioningStatus: status.provisioningStatus ?? "PENDING",
          phoneNumberE164: status.phoneNumberE164 ?? null,
        }}
      />
    </>
  );
}

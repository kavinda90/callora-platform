import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { redirect, unstable_rethrow } from "next/navigation";
import AppShell from "@/components/app-shell/app-shell";
import { ToastProvider } from "@/components/ui/toast";
import {
  getOnboardingStatus,
  type OnboardingStatus,
} from "@/app/actions/onboarding";
import { getBillingStatus } from "@/app/actions/billing-status";
import BillingStatusBanner from "@/components/billing-status-banner";
import CreditBanners from "@/components/credit-banners";
import TrialBanner from "@/components/TrialBanner";
import { getDeletionState } from "@/app/actions/gdpr";
import ClosedScreen from "./settings/data/closed-screen";
import DataView from "./settings/data/data-view";

export default async function DashboardLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const session = await getServerSession(authOptions);

  if (!session) {
    redirect("/login");
  }

  // Gate the dashboard on email verification + onboarding completion. If the
  // settings endpoint is unreachable, fall through and render the dashboard
  // rather than redirect-loop the user.
  let status: OnboardingStatus | null = null;
  try {
    status = await getOnboardingStatus();
  } catch (err) {
    unstable_rethrow(err);
    status = null;
  }

  if (status) {
    if (status.emailVerified === false) {
      redirect("/verify-email-pending");
    }
    if (status.onboardingStep && status.onboardingStep !== "complete") {
      redirect("/onboarding");
    }
  }

  // No onboarding step means settings didn't answer, which is what happens to a
  // closed organisation. This replaces every dashboard page, without a redirect,
  // so an admin with an unfinished deletion can always finish it.
  if (!status?.onboardingStep) {
    const deletion = await getDeletionState();
    if (deletion.kind === "unfinished") {
      return (
        <ClosedScreen>
          <DataView orgName={deletion.name} unfinished />
        </ClosedScreen>
      );
    }
    if (deletion.kind === "closed") return <ClosedScreen />;
  }

  // Fetch billing status (permissive — works for PAST_DUE/SUSPENDED orgs).
  // Failures are tolerated so a backend hiccup doesn't break the dashboard.
  const billing = await getBillingStatus();

  return (
    <ToastProvider>
      <BillingStatusBanner orgStatus={billing?.orgStatus} />
      <TrialBanner />
      <CreditBanners
        isOutOfCredits={billing?.payg?.isOutOfCredits}
        isLowBalance={billing?.payg?.isLowBalance}
        balanceCents={billing?.balanceCents}
      />
      <AppShell
        userName={session.user?.name || "User"}
        userEmail={session.user?.email || ""}
      >
        {children}
      </AppShell>
    </ToastProvider>
  );
}

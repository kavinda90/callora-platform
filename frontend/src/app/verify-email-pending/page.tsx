import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import VerifyEmailPendingClient from "./verify-email-pending-client";

export default async function VerifyEmailPendingPage({
  searchParams,
}: {
  searchParams: Promise<{ email?: string }>;
}) {
  const [session, params] = await Promise.all([
    getServerSession(authOptions),
    searchParams,
  ]);
  const email = params?.email || session?.user?.email || null;

  return <VerifyEmailPendingClient email={email} />;
}

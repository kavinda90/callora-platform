import type { Metadata } from "next";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import AcceptInvitation from "./accept-invitation";

export const metadata: Metadata = { title: "Join your team | Callora", robots: { index: false } };

export default async function AcceptInvitationPage() {
  const session = await getServerSession(authOptions);
  return <AcceptInvitation signedInAs={session?.user?.email ?? null} />;
}

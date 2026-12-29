import { unstable_rethrow } from "next/navigation";
import { getServerSession } from "next-auth";
import { listInvitations, listTeam } from "@/app/actions/team";
import { TeamInvitations } from "@/components/team-invitations";
import { TeamManager } from "@/components/team-manager";
import { authOptions } from "@/lib/auth";

export const dynamic = "force-dynamic";

export default async function TeamPage() {
  const session = await getServerSession(authOptions);
  const isAdmin = session?.user?.role === "ADMIN";
  let team: Awaited<ReturnType<typeof listTeam>> | null = null;
  try {
    team = await listTeam();
  } catch (err) {
    unstable_rethrow(err);
  }
  const open = isAdmin && team ? await listInvitations() : null;

  return (
    <div className="mt-3 max-w-4xl">
      <h1 className="text-2xl font-bold text-ink-900">Team</h1>
      <p className="mt-1 text-sm text-ink-700">
        {isAdmin
          ? "Invite people, change what they can do, or remove them."
          : "The people in your organisation. Only an admin can change roles or remove someone."}
      </p>
      <div className="mt-5 space-y-5">
        {open ? (
          <TeamInvitations {...open} />
        ) : isAdmin && team ? (
          <p role="alert" className="rounded-xl bg-red-100 px-4 py-3 text-sm text-red-700">
            We couldn&apos;t load your invitations. Please try again later.
          </p>
        ) : null}
        {team ? (
          <TeamManager team={team} currentUserId={session?.user?.id ?? ""} canEdit={isAdmin} />
        ) : (
          <p role="alert" className="rounded-xl bg-red-100 px-4 py-3 text-sm text-red-700">
            We couldn&apos;t load your team. Please try again later.
          </p>
        )}
      </div>
    </div>
  );
}

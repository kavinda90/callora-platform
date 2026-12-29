"use client";

import { useState, useTransition } from "react";
import { UserMinus } from "lucide-react";
import { changeTeamRole, removeTeamMember, type TeamMember } from "@/app/actions/team";
import { Button } from "@/components/ui/button";
import { ConfirmationModal } from "./confirmation-modal";

const ROLE_NAMES: Record<string, string> = { ADMIN: "Admin", MEMBER: "Member", VIEWER: "Viewer" };
const ROLE_STYLES: Record<string, string> = {
  ADMIN: "bg-brand-50 text-red-700",
  MEMBER: "bg-horizonBlue-100 text-horizonBlue-600",
  VIEWER: "bg-lightPrimary text-ink-700",
};

/** A viewer can do everything a member can, so the role is only offered to someone who has it. */
const rolesFor = (member: TeamMember) => (member.role === "VIEWER" ? ["ADMIN", "MEMBER", "VIEWER"] : ["ADMIN", "MEMBER"]);
const nameOf = (member: TeamMember) => member.name || member.email;

const KEYS = "The API keys they created stop working at once, so any tool that uses one stops until an admin creates a new key.";
const ZAPIER = "Your Zapier address stops working too.";
const CHECK_WEBHOOKS = "Webhooks they added, also through Zapier, keep sending: check your webhook list.";
const CHECK_ALL =
  "Some things they set up keep working, so check them: webhooks, also through Zapier, a calendar connected with their account, and phone numbers that calls are transferred to. Billing emails from Stripe may also still go to their address.";

type Pending = { member: TeamMember; role: string | null };

function textFor({ member, role }: Pending) {
  const zapier = member.role === "ADMIN" ? ` ${ZAPIER}` : "";
  if (role) {
    return {
      title: "Remove admin access?",
      message: `${nameOf(member)} will be signed out. ${KEYS}${zapier} ${CHECK_WEBHOOKS}`,
      confirmText: "Remove admin access",
    };
  }
  return {
    title: `Remove ${nameOf(member)}?`,
    message: `They are signed out at once and can no longer sign in. Their open tasks, deals and leads, and their contacts, move to you. Notes and finished work keep their name. ${KEYS}${zapier} ${CHECK_ALL} You can't undo this.`,
    confirmText: "Remove from team",
  };
}

export function TeamManager({ team, currentUserId, canEdit }: { team: TeamMember[]; currentUserId: string; canEdit: boolean }) {
  const [busy, startTransition] = useTransition();
  const [error, setError] = useState("");
  const [pending, setPending] = useState<Pending | null>(null);

  function run(action: () => Promise<{ error?: string }>) {
    setError("");
    startTransition(async () => {
      const result = await action().catch(() => ({ error: "We couldn't reach Callora. Please try again." }));
      if (result.error) setError(result.error);
    });
  }

  function confirm() {
    if (pending) {
      const { member, role } = pending;
      run(() => (role ? changeTeamRole(member.id, role) : removeTeamMember(member.id)));
    }
    setPending(null);
  }

  return (
    <div className="space-y-3">
      {error ? (
        <p role="alert" className="rounded-xl bg-red-100 px-4 py-3 text-sm text-red-700">
          {error}
        </p>
      ) : null}

      <ConfirmationModal
        isOpen={pending !== null}
        onClose={() => setPending(null)}
        onConfirm={confirm}
        {...(pending ? textFor(pending) : { title: "", message: "" })}
        danger
      />

      <div className="overflow-x-auto rounded-xl border border-ink-200">
        <table className="min-w-full">
          <thead className="bg-lightPrimary">
            <tr className="text-left text-xs font-bold uppercase tracking-wider text-ink-700">
              <th className="px-5 py-3">Person</th>
              <th className="px-5 py-3">Joined</th>
              <th className="px-5 py-3">Role</th>
              {canEdit ? (
                <th className="px-5 py-3">
                  <span className="sr-only">Remove</span>
                </th>
              ) : null}
            </tr>
          </thead>
          <tbody className="divide-y divide-ink-200 bg-white">
            {team.map((member) => {
              const isYou = member.id === currentUserId;
              const editable = canEdit && !isYou;
              return (
                <tr key={member.id} className="text-sm">
                  <td className="px-5 py-4">
                    <p className="font-bold text-ink-900">
                      {nameOf(member)}
                      {isYou ? <span className="ml-1.5 text-xs font-medium text-ink-700">(you)</span> : null}
                    </p>
                    {member.name ? <p className="text-xs text-ink-700">{member.email}</p> : null}
                  </td>
                  <td className="px-5 py-4 text-ink-700">{new Date(member.createdAt).toLocaleDateString("en-US", { timeZone: "UTC" })}</td>
                  <td className="px-5 py-4">
                    {editable ? (
                      <select
                        aria-label={`Role of ${nameOf(member)}`}
                        value={member.role}
                        disabled={busy}
                        onChange={(e) => {
                          const role = e.target.value;
                          if (member.role === "ADMIN") setPending({ member, role });
                          else run(() => changeTeamRole(member.id, role));
                        }}
                        className="rounded-xl border border-ink-200 bg-white px-3 py-2 text-sm font-medium text-ink-900 focus:border-red-500 disabled:opacity-50"
                      >
                        {rolesFor(member).map((role) => (
                          <option key={role} value={role}>
                            {ROLE_NAMES[role]}
                          </option>
                        ))}
                      </select>
                    ) : (
                      <span className={`inline-block rounded-full px-3 py-1 text-xs font-bold ${ROLE_STYLES[member.role] ?? ""}`}>
                        {ROLE_NAMES[member.role] ?? member.role}
                      </span>
                    )}
                  </td>
                  {canEdit ? (
                    <td className="px-5 py-4 text-right">
                      {editable ? (
                        <Button
                          variant="outline"
                          disabled={busy}
                          aria-label={`Remove ${nameOf(member)}`}
                          onClick={() => setPending({ member, role: null })}
                        >
                          <UserMinus aria-hidden />
                          Remove
                        </Button>
                      ) : null}
                    </td>
                  ) : null}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}

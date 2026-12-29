"use client";

import { useState, useTransition } from "react";
import Link from "next/link";
import { inviteToTeam, resendInvitation, withdrawInvitation, type Invitations } from "@/app/actions/team";
import { Button } from "@/components/ui/button";

const OUTCOMES = {
  sent: { text: "We've sent the invitation. The link is valid for 7 days.", failed: false },
  maybe_sent: { text: "The invitation is saved, but we don't know whether the email went out. Ask the person before you send it again.", failed: true },
  not_sent: { text: "The invitation is saved, but the email wasn't sent. Try \"Send again\" in a while.", failed: true },
};
const day = (iso: string) => new Date(iso).toLocaleDateString("en-US", { dateStyle: "medium", timeZone: "UTC" });
const field = "rounded-xl border border-ink-200 bg-white px-3 py-2 text-sm text-ink-900 focus:border-red-500 disabled:opacity-50";

/** Inviting people, for admins (CAL-259). */
export function TeamInvitations({ invitations, members, limit }: Invitations) {
  const [busy, startTransition] = useTransition();
  const [email, setEmail] = useState("");
  const [role, setRole] = useState("MEMBER");
  const [note, setNote] = useState<{ text: string; failed: boolean } | null>(null);
  const used = members + invitations.filter((i) => !i.expired).length;
  const full = used >= limit;

  function send(action: () => ReturnType<typeof inviteToTeam>, done?: () => void) {
    setNote(null);
    startTransition(async () => {
      const answer = await action().catch(() => ({ error: "We couldn't reach Callora. Reload the page before you try again." }));
      if ("error" in answer) return setNote({ text: answer.error, failed: true });
      setNote(OUTCOMES[answer.email]);
      done?.();
    });
  }

  function withdraw(id: string) {
    setNote(null);
    startTransition(async () => {
      const answer = await withdrawInvitation(id).catch(() => ({ error: "We couldn't reach Callora. Please try again." }));
      setNote(answer.error ? { text: answer.error, failed: true } : { text: "The invitation is withdrawn. Its link no longer works.", failed: false });
    });
  }

  return (
    <section className="space-y-4 rounded-xl border border-ink-200 bg-white p-5">
      <div>
        <h2 className="text-lg font-bold text-ink-900">Invite someone</h2>
        <p className="mt-1 text-sm text-ink-700">
          {limit <= 1 && members <= 1 ? "Your plan is for one person." : `${used} of ${limit} places used, including open invitations.`}{" "}
          {full ? (
            <>
              To invite someone, {limit > 1 ? "remove a person, withdraw an invitation or " : ""}
              <Link href="/billing" className="font-semibold text-red-700 underline">
                choose a larger plan
              </Link>
              .
            </>
          ) : null}
        </p>
      </div>

      {full ? null : (
        <form
          className="flex flex-wrap items-end gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            send(() => inviteToTeam(email, role), () => setEmail(""));
          }}
        >
          <label className="flex min-w-60 flex-1 flex-col gap-1 text-sm font-medium text-ink-900">
            Email address
            <input type="email" required maxLength={254} autoComplete="off" value={email} disabled={busy} onChange={(e) => setEmail(e.target.value)} className={field} />
          </label>
          <label className="flex flex-col gap-1 text-sm font-medium text-ink-900">
            Role
            <select value={role} disabled={busy} onChange={(e) => setRole(e.target.value)} className={field}>
              <option value="MEMBER">Member</option>
              <option value="ADMIN">Admin</option>
            </select>
          </label>
          <Button type="submit" disabled={busy}>
            Send invitation
          </Button>
          <p className="basis-full text-xs text-ink-700">
            Admins can also manage billing, the team and API keys. If someone already uses Callora with this address, invite another address.
          </p>
        </form>
      )}

      {note ? (
        <p role={note.failed ? "alert" : "status"} className={`text-sm ${note.failed ? "text-red-700" : "text-emerald-700"}`}>
          {note.text}
        </p>
      ) : null}

      {invitations.length > 0 ? (
        <ul className="divide-y divide-ink-200 border-t border-ink-200">
          {invitations.map((i) => (
            <li key={i.id} className="flex flex-wrap items-center justify-between gap-3 py-3 text-sm">
              <div className="min-w-0">
                <p className="break-all font-medium text-ink-900">{i.email}</p>
                <p className="text-xs text-ink-700">
                  {i.role === "ADMIN" ? "Admin" : "Member"} · {i.expired ? "Expired" : "Valid until"} {day(i.expiresAt)}
                </p>
              </div>
              <div className="flex gap-2">
                <Button variant="outline" disabled={busy} aria-label={`Send the invitation to ${i.email} again`} onClick={() => send(() => resendInvitation(i.id))}>
                  Send again
                </Button>
                <Button variant="outline" disabled={busy} aria-label={`Withdraw the invitation to ${i.email}`} onClick={() => withdraw(i.id)}>
                  Withdraw
                </Button>
              </div>
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}

"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { signOut } from "next-auth/react";
import { acceptInvitation, previewInvitation } from "@/app/actions/team";
import { AuthError, AuthField, AuthShell, AuthSubmit, AuthSuccess, AuthTopLink } from "@/components/AuthShell";
import PasswordChecklist from "@/components/password-checklist";
import { Button } from "@/components/ui/button";

type Preview = { email: string; role: string; organizationName: string };

const UNREACHABLE = "We couldn't reach Callora. Please try again.";
/** The part after "#", which the browser doesn't send to any server. */
const tokenFromLink = () => new URLSearchParams(window.location.hash.slice(1)).get("token") ?? "";

export default function AcceptInvitation({ signedInAs }: { signedInAs: string | null }) {
  // The token that was previewed, so that the form can't send another one.
  const [preview, setPreview] = useState<(Preview & { token: string }) | null>(null);
  const [problem, setProblem] = useState("");
  const [name, setName] = useState("");
  const [password, setPassword] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [joined, setJoined] = useState(false);

  useEffect(() => {
    if (signedInAs) return;
    let latest = 0;
    const load = async () => {
      const mine = ++latest;
      const token = tokenFromLink();
      const answer = await previewInvitation(token).catch(() => ({ error: UNREACHABLE }));
      if (mine !== latest) return;
      setError("");
      setJoined(false);
      setProblem("error" in answer ? answer.error : "");
      setPreview("error" in answer ? null : { ...answer.data, token });
    };
    void load();
    // Another link opened in the same tab doesn't reload the page.
    window.addEventListener("hashchange", load);
    return () => {
      latest = -1;
      window.removeEventListener("hashchange", load);
    };
  }, [signedInAs]);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!preview) return;
    setError("");
    setLoading(true);
    const answer = await acceptInvitation(preview.token, name, password).catch(() => ({ error: UNREACHABLE }));
    setLoading(false);
    if ("error" in answer) setError(answer.error);
    else setJoined(true);
  }

  async function signOutFirst() {
    setError("");
    try {
      await signOut({ redirect: false });
      window.location.reload();
    } catch {
      setError("We couldn't sign you out. Please try again.");
    }
  }

  const signIn = (
    <p className="text-center text-[13px]">
      <Link href="/login" className="font-semibold text-red-700 hover:text-red-800">
        Continue to sign in →
      </Link>
    </p>
  );

  return (
    <AuthShell
      eyebrow="Team invitation"
      title={preview ? `Join ${preview.organizationName}` : "Join your team"}
      subtitle={preview && !joined ? `You're invited as ${preview.role === "ADMIN" ? "an admin" : "a member"}. Choose a password to create your account.` : undefined}
      topRight={<AuthTopLink prefix="Have an account?" cta="Sign in" href="/login" />}
      legalFooter={false}
    >
      {signedInAs ? (
        <div className="space-y-4 text-sm text-ink-700">
          <p>You&apos;re signed in as {signedInAs}. Sign out first to use this invitation.</p>
          <Button type="button" onClick={signOutFirst}>
            Sign out and continue
          </Button>
          {error && <AuthError>{error}</AuthError>}
        </div>
      ) : joined ? (
        <div className="space-y-4">
          <AuthSuccess>Your account is ready.</AuthSuccess>
          {signIn}
        </div>
      ) : problem ? (
        <AuthError>{problem}</AuthError>
      ) : !preview ? (
        <p role="status" className="text-sm text-ink-700">
          Checking your invitation…
        </p>
      ) : (
        <form onSubmit={handleSubmit} className="space-y-4">
          <div>
            <p className="text-[13px] font-semibold text-ink-900">Email</p>
            <p className="mt-1 break-all text-sm text-ink-700">{preview.email}</p>
          </div>
          <AuthField label="Your name" type="text" required autoComplete="name" value={name} onChange={setName} />
          <div>
            <AuthField label="Password" type="password" required autoComplete="new-password" value={password} onChange={setPassword} />
            <PasswordChecklist password={password} />
          </div>
          {error && <AuthError>{error}</AuthError>}
          <AuthSubmit loading={loading} loadingLabel="Joining…" label="Join the team" />
          <p className="text-xs text-ink-700">
            By joining, you agree to the{" "}
            <Link href="/terms" className="underline">
              terms
            </Link>{" "}
            and the{" "}
            <Link href="/privacy" className="underline">
              privacy policy
            </Link>
            .
          </p>
        </form>
      )}
    </AuthShell>
  );
}

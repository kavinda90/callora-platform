"use client";

import Link from "next/link";
import { useState } from "react";
import {
  resendVerificationEmail,
  resendVerificationEmailPublic,
} from "@/app/actions/auth";
import {
  AuthShell,
  AuthTopLink,
  AuthSpinner,
  AuthError,
  AuthSuccess,
} from "@/components/AuthShell";

export default function VerifyEmailPendingClient({
  email,
}: {
  email: string | null;
}) {
  const [state, setState] = useState<"idle" | "sending" | "sent" | "error">(
    "idle",
  );
  const [message, setMessage] = useState("");

  async function handleResend() {
    setState("sending");
    setMessage("");
    const result = email
      ? await resendVerificationEmailPublic(email)
      : await resendVerificationEmail();
    if ("error" in result && result.error) {
      setState("error");
      setMessage(result.error);
      return;
    }
    if ("alreadyVerified" in result && result.alreadyVerified) {
      setState("sent");
      setMessage("Your email is already verified. Refresh to continue.");
      return;
    }
    setState("sent");
    setMessage("Verification email sent. Check your inbox.");
  }

  return (
    <AuthShell
      eyebrow="Verify email"
      title="Check your inbox."
      subtitle={
        <>
          We&rsquo;ve sent a verification link
          {email && (
            <>
              {" "}
              to <span className="font-semibold text-ink-900">{email}</span>
            </>
          )}
          . Click the link in that email to continue.
        </>
      }
      topRight={
        <AuthTopLink
          prefix="Wrong account?"
          cta="Sign in with another"
          href="/login"
        />
      }
      legalFooter={false}
    >
      <button
        type="button"
        onClick={handleResend}
        disabled={state === "sending"}
        className="inline-flex w-full items-center justify-center gap-2 rounded-full bg-red-500 px-6 py-3.5 text-[14px] font-semibold text-white transition-colors hover:bg-red-600 disabled:cursor-not-allowed disabled:opacity-60"
        style={{ boxShadow: "0 10px 24px -8px rgba(232,12,64,.45)" }}
      >
        {state === "sending" ? (
          <>
            <AuthSpinner />
            Sending…
          </>
        ) : (
          <>
            Resend verification email
            <span aria-hidden>→</span>
          </>
        )}
      </button>

      {message && (
        <div className="mt-4">
          {state === "error" ? (
            <AuthError>{message}</AuthError>
          ) : (
            <AuthSuccess>{message}</AuthSuccess>
          )}
        </div>
      )}

      <p
        className="mt-6 text-center font-mono uppercase text-ink-400"
        style={{ fontSize: "10.5px", letterSpacing: "0.14em" }}
      >
        Didn&rsquo;t get it? Check your spam folder, or{" "}
        <Link href="/login" className="text-ink-700 hover:text-ink-900">
          sign in
        </Link>{" "}
        to try a different email.
      </p>
    </AuthShell>
  );
}

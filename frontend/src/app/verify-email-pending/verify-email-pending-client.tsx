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
import { Button } from "@/components/ui/button";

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
      <Button
        type="button"
        onClick={handleResend}
        disabled={state === "sending"}
        size="lg"
        className="w-full"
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
      </Button>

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

"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { resendVerificationEmail, verifyEmail } from "@/app/actions/auth";
import {
  AuthShell,
  AuthField,
  AuthSpinner,
  AuthSubmit,
  AuthError,
  AuthSuccess,
} from "@/components/AuthShell";
import { Button } from "@/components/ui/button";

type Status = "form" | "sending" | "success" | "error";

export default function VerifyEmailClient({
  isLoggedIn,
}: {
  isLoggedIn: boolean;
}) {
  const searchParams = useSearchParams();
  const router = useRouter();
  const token = searchParams.get("token") ?? "";

  const [status, setStatus] = useState<Status>(token ? "form" : "error");
  const [password, setPassword] = useState("");
  const [errorMsg, setErrorMsg] = useState("");
  const [resendState, setResendState] = useState<
    "idle" | "sending" | "sent" | "error"
  >("idle");
  const [resendMsg, setResendMsg] = useState("");

  // A button and the password, not the link alone: a mail scanner opens links, and
  // a stranger may have signed up with this address (CAL-161).
  async function handleVerify(e: React.FormEvent) {
    e.preventDefault();
    setStatus("sending");
    setErrorMsg("");
    try {
      const result = await verifyEmail(token, password);
      if ("error" in result && result.error) {
        setErrorMsg(result.error);
        setStatus("linkInvalid" in result && result.linkInvalid ? "error" : "form");
        return;
      }
      setStatus("success");
      const target =
        ("redirect" in result && (result.redirect as string)) || "/onboarding";
      setTimeout(() => {
        router.push(target);
      }, 1500);
    } catch {
      setErrorMsg("Something went wrong. Please try again.");
      setStatus("form");
    }
  }

  async function handleResend() {
    setResendState("sending");
    setResendMsg("");
    const result = await resendVerificationEmail();
    if ("error" in result && result.error) {
      setResendState("error");
      setResendMsg(result.error);
      return;
    }
    if (result.alreadyVerified) {
      setResendState("sent");
      setResendMsg("Your email is already verified. You can sign in now.");
      return;
    }
    setResendState("sent");
    setResendMsg("Verification email sent. Check your inbox.");
  }

  const eyebrow =
    status === "form" || status === "sending"
      ? "Verify email"
      : status === "success"
        ? "Verified"
        : "Verification";
  const title =
    status === "form" || status === "sending"
      ? "Confirm it's you."
      : status === "success"
        ? "Email verified."
        : "Verification failed.";
  const subtitle =
    status === "form" || status === "sending"
      ? "Enter the password you chose at sign-up to verify this email address."
      : status === "success"
        ? "Setting up your account."
        : "We couldn't verify your email with that link.";

  return (
    <AuthShell
      eyebrow={eyebrow}
      title={title}
      subtitle={subtitle}
      legalFooter={false}
    >
      {(status === "form" || status === "sending") && (
        <form onSubmit={handleVerify} className="space-y-4">
          <AuthField
            label="Password"
            type="password"
            autoComplete="current-password"
            required
            value={password}
            onChange={setPassword}
          />
          {errorMsg && <AuthError>{errorMsg}</AuthError>}
          <AuthSubmit
            loading={status === "sending"}
            loadingLabel="Verifying…"
            label="Verify email"
          />
          <p className="text-[13px] text-ink-600">
            Forgot it, or didn&apos;t sign up yourself?{" "}
            <Link href="/forgot-password" className="font-medium underline">
              Set a new password
            </Link>
            . That verifies your address too, so you can sign in afterwards.
          </p>
        </form>
      )}

      {status === "success" && (
        <div className="flex flex-col items-center gap-3 py-2 text-ink-600">
          <AuthSuccess>Setting up your account…</AuthSuccess>
          <AuthSpinner />
        </div>
      )}

      {status === "error" && (
        <div className="space-y-4">
          <AuthError>
            {errorMsg || "Invalid or expired verification link."}
          </AuthError>

          {isLoggedIn ? (
            <>
              <Button
                type="button"
                onClick={handleResend}
                disabled={resendState === "sending"}
                size="lg"
                className="w-full"
              >
                {resendState === "sending" ? (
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
              {resendMsg &&
                (resendState === "error" ? (
                  <AuthError>{resendMsg}</AuthError>
                ) : (
                  <AuthSuccess>{resendMsg}</AuthSuccess>
                ))}
            </>
          ) : (
            <Button asChild size="lg" className="w-full">
              <Link href="/login">
                Back to sign in <span aria-hidden>→</span>
              </Link>
            </Button>
          )}
        </div>
      )}
    </AuthShell>
  );
}

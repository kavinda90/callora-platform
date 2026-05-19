"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { resendVerificationEmail, verifyEmail } from "@/app/actions/auth";
import {
  AuthShell,
  AuthSpinner,
  AuthSubmit,
  AuthError,
  AuthSuccess,
} from "@/components/AuthShell";
import { Button } from "@/components/ui/button";

type Status = "loading" | "success" | "error";

export default function VerifyEmailClient({
  isLoggedIn,
}: {
  isLoggedIn: boolean;
}) {
  const searchParams = useSearchParams();
  const router = useRouter();
  const token = searchParams.get("token") ?? "";

  const [status, setStatus] = useState<Status>("loading");
  const [errorMsg, setErrorMsg] = useState("");
  const [resendState, setResendState] = useState<
    "idle" | "sending" | "sent" | "error"
  >("idle");
  const [resendMsg, setResendMsg] = useState("");

  useEffect(() => {
    let cancelled = false;
    async function run() {
      const result = await verifyEmail(token);
      if (cancelled) return;
      if ("error" in result && result.error) {
        setErrorMsg(result.error);
        setStatus("error");
        return;
      }
      setStatus("success");
      const target =
        ("redirect" in result && (result.redirect as string)) || "/onboarding";
      setTimeout(() => {
        router.push(target);
      }, 1500);
    }
    run();
    return () => {
      cancelled = true;
    };
  }, [token, router]);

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
    status === "loading"
      ? "Verifying"
      : status === "success"
        ? "Verified"
        : "Verification";
  const title =
    status === "loading"
      ? "Hold on a second…"
      : status === "success"
        ? "Email verified."
        : "Verification failed.";
  const subtitle =
    status === "loading"
      ? "We're confirming your email address."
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
      {status === "loading" && (
        <div className="flex items-center justify-center py-4 text-ink-600">
          <AuthSpinner />
          <span className="ml-3 text-[13px]">Verifying your email…</span>
        </div>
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

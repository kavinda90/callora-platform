"use client";

import { signIn } from "next-auth/react";
import { Suspense, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import Link from "next/link";
import Image from "next/image";
import { Button } from "@/components/ui/button";
import DeletedNotice from "./deleted-notice";

export default function LoginPage() {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const router = useRouter();

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError("");
    setLoading(true);
    const res = await signIn("credentials", {
      email,
      password,
      redirect: false,
    });
    setLoading(false);
    if (res?.ok) {
      router.push("/dashboard");
      return;
    }
    const errMsg = res?.error || "";
    if (errMsg.startsWith("REQUIRES_2FA:")) {
      const challenge = errMsg.slice("REQUIRES_2FA:".length);
      sessionStorage.setItem("callora_2fa_challenge", challenge);
      router.push("/login/2fa");
      return;
    }
    if (errMsg === "EMAIL_NOT_VERIFIED") {
      router.push(`/verify-email-pending?email=${encodeURIComponent(email)}`);
      return;
    }
    if (errMsg === "RATE_LIMITED") {
      setError("Too many attempts to sign in. Try again in an hour, or reset your password to sign in now.");
      return;
    }
    setError("Invalid email or password. Please try again.");
  };

  const ssoGoogle = process.env.NEXT_PUBLIC_SSO_GOOGLE_ENABLED === "true";
  const ssoMicrosoft = process.env.NEXT_PUBLIC_SSO_MICROSOFT_ENABLED === "true";
  const hasSSO = ssoGoogle || ssoMicrosoft;

  return (
    <div className="relative min-h-screen bg-paper text-ink-900">
      {/* Soft red halo under the form */}
      <div
        aria-hidden
        className="pointer-events-none absolute left-1/2 top-[18%] -z-0 h-[420px] w-[420px] -translate-x-1/2"
        style={{
          background:
            "radial-gradient(circle, rgba(232,12,64,0.10), transparent 65%)",
        }}
      />

      <header className="relative z-10 flex items-center justify-between px-6 pt-6 sm:px-10">
        <Link href="/" aria-label="Callora" className="inline-flex">
          <Image
            src="/callora-horizontal.png"
            alt="Callora"
            width={140}
            height={26}
            priority
            className="h-[26px] w-auto"
          />
        </Link>
        <Link
          href="/register"
          className="font-mono uppercase text-ink-500 transition-colors hover:text-ink-900"
          style={{ fontSize: "11px", letterSpacing: "0.14em" }}
        >
          New here?
          <span className="ml-2 text-red-500">Create an account →</span>
        </Link>
      </header>

      <main className="relative z-10 flex min-h-[calc(100vh-72px)] items-center justify-center px-6 py-12">
        <div className="w-full max-w-[420px]">
          <DeletedNotice />

          <div className="mb-8 text-center">
            <span
              className="inline-flex items-center gap-2.5 font-mono uppercase text-red-500"
              style={{ fontSize: "11px", letterSpacing: "0.14em" }}
            >
              <span aria-hidden className="inline-block h-px w-[22px] bg-red-500" />
              Sign in
            </span>
            <h1
              className="mt-4 font-sans font-bold text-ink-900"
              style={{
                fontSize: "clamp(32px, 4vw, 40px)",
                lineHeight: 1.05,
                letterSpacing: "-0.028em",
              }}
            >
              Welcome back.
            </h1>
            <p className="mt-3 text-[14px] text-ink-600">
              Sign in to your Callora account to keep the pipeline moving.
            </p>
          </div>

          {/* useSearchParams needs a boundary to prerender the rest of the page */}
          <Suspense>
            <SessionExpiredNotice />
          </Suspense>

          <div className="rounded-2xl border border-ink-200 bg-white p-7 shadow-card">
            {hasSSO && (
              <>
                <div className="space-y-2.5">
                  {ssoGoogle && (
                    <SSOButton
                      label="Continue with Google"
                      onClick={() =>
                        signIn("google", { callbackUrl: "/dashboard" })
                      }
                    />
                  )}
                  {ssoMicrosoft && (
                    <SSOButton
                      label="Continue with Microsoft"
                      onClick={() =>
                        signIn("azure-ad", { callbackUrl: "/dashboard" })
                      }
                    />
                  )}
                </div>
                <div className="my-5 flex items-center gap-3">
                  <div className="h-px flex-1 bg-ink-200" />
                  <span
                    className="font-mono uppercase text-ink-400"
                    style={{ fontSize: "10px", letterSpacing: "0.14em" }}
                  >
                    or
                  </span>
                  <div className="h-px flex-1 bg-ink-200" />
                </div>
              </>
            )}

            <form onSubmit={handleSubmit} className="space-y-4">
              <FormField
                label="Email"
                type="email"
                value={email}
                onChange={setEmail}
                autoComplete="email"
                placeholder="you@company.com"
              />
              <FormField
                label="Password"
                type="password"
                value={password}
                onChange={setPassword}
                autoComplete="current-password"
                placeholder="Enter your password"
                hint={
                  <Link
                    href="/forgot-password"
                    className="text-[12px] font-semibold text-red-500 transition-colors hover:text-red-600"
                  >
                    Forgot password?
                  </Link>
                }
              />

              {error && (
                <div
                  role="alert"
                  className="rounded-md border border-red-200 bg-red-50 px-3 py-2.5 text-[13px] text-red-700"
                >
                  {error}
                </div>
              )}

              <Button
                type="submit"
                disabled={loading}
                size="lg"
                className="w-full"
              >
                {loading ? (
                  <>
                    <Spinner />
                    Signing in…
                  </>
                ) : (
                  <>
                    Sign in
                    <span aria-hidden>→</span>
                  </>
                )}
              </Button>
            </form>
          </div>

          <p
            className="mt-6 text-center font-mono uppercase text-ink-400"
            style={{ fontSize: "10.5px", letterSpacing: "0.14em" }}
          >
            By signing in you agree to our{" "}
            <Link href="/terms" className="text-ink-700 hover:text-ink-900">
              Terms
            </Link>{" "}
            and{" "}
            <Link href="/privacy" className="text-ink-700 hover:text-ink-900">
              Privacy
            </Link>
          </p>
        </div>
      </main>
    </div>
  );
}

/* ─────────────── Helpers ─────────────── */

function SessionExpiredNotice() {
  if (useSearchParams().get("reason") !== "session-expired") return null;
  return (
    <div
      role="status"
      className="mb-4 rounded-md border border-amber-200 bg-amber-50 px-3 py-2.5 text-center text-[13px] text-amber-900"
    >
      Your session has ended. Please sign in again.
    </div>
  );
}

function SSOButton({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <Button
      type="button"
      onClick={onClick}
      variant="outline"
      size="lg"
      className="w-full"
    >
      {label}
    </Button>
  );
}

function FormField({
  label,
  type,
  value,
  onChange,
  autoComplete,
  placeholder,
  hint,
}: {
  label: string;
  type: string;
  value: string;
  onChange: (v: string) => void;
  autoComplete?: string;
  placeholder?: string;
  hint?: React.ReactNode;
}) {
  return (
    <label className="block">
      <div className="mb-1.5 flex items-center justify-between">
        <span className="text-[13px] font-semibold text-ink-900">{label}</span>
        {hint}
      </div>
      <input
        type={type}
        required
        value={value}
        onChange={(e) => onChange(e.target.value)}
        autoComplete={autoComplete}
        placeholder={placeholder}
        className="h-11 w-full rounded-md border border-ink-200 bg-white px-3.5 text-[14px] text-ink-900 placeholder:text-ink-400 outline-none transition-colors focus:border-red-500 focus:ring-2 focus:ring-red-100"
      />
    </label>
  );
}

function Spinner() {
  return (
    <svg
      className="h-4 w-4 animate-spin"
      fill="none"
      viewBox="0 0 24 24"
      aria-hidden
    >
      <circle
        className="opacity-25"
        cx="12"
        cy="12"
        r="10"
        stroke="currentColor"
        strokeWidth="4"
      />
      <path
        className="opacity-75"
        fill="currentColor"
        d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z"
      />
    </svg>
  );
}

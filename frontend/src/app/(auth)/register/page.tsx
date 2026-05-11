"use client";

import { register } from "@/app/actions/auth";
import { useRouter } from "next/navigation";
import { useState } from "react";
import Link from "next/link";
import Image from "next/image";
import PasswordChecklist from "@/components/password-checklist";

export default function RegisterPage() {
  const router = useRouter();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [password, setPassword] = useState("");

  async function handleSubmit(formData: FormData) {
    setError("");
    setLoading(true);
    try {
      await register(formData);
      router.push("/verify-email-pending");
    } catch (err: any) {
      setError(err.message || "Registration failed. Please try again.");
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="relative min-h-screen bg-paper text-ink-900">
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
          href="/login"
          className="font-mono uppercase text-ink-500 transition-colors hover:text-ink-900"
          style={{ fontSize: "11px", letterSpacing: "0.14em" }}
        >
          Already a member?
          <span className="ml-2 text-red-500">Sign in →</span>
        </Link>
      </header>

      <main className="relative z-10 flex min-h-[calc(100vh-72px)] items-start justify-center px-6 py-12">
        <div className="w-full max-w-[460px]">
          <div className="mb-8 text-center">
            <span
              className="inline-flex items-center gap-2.5 font-mono uppercase text-red-500"
              style={{ fontSize: "11px", letterSpacing: "0.14em" }}
            >
              <span aria-hidden className="inline-block h-px w-[22px] bg-red-500" />
              Get started
            </span>
            <h1
              className="mt-4 font-sans font-bold text-ink-900"
              style={{
                fontSize: "clamp(32px, 4vw, 40px)",
                lineHeight: 1.05,
                letterSpacing: "-0.028em",
              }}
            >
              Create your Callora account.
            </h1>
            <p className="mt-3 text-[14px] text-ink-600">
              14-day free trial. No credit card required.
            </p>
          </div>

          <div className="rounded-2xl border border-ink-200 bg-white p-7 shadow-card">
            <form className="space-y-4" action={handleSubmit}>
              <Field
                label="Full name"
                name="name"
                type="text"
                required
                autoComplete="name"
                placeholder="Jane Smith"
              />
              <Field
                label="Company name"
                name="orgName"
                type="text"
                required
                placeholder="Acme Corp"
              />
              <Field
                label="Work email"
                name="email"
                type="email"
                required
                autoComplete="email"
                placeholder="you@company.com"
              />
              <div>
                <Field
                  label="Password"
                  name="password"
                  type="password"
                  required
                  autoComplete="new-password"
                  placeholder="Choose a strong password"
                  value={password}
                  onChange={setPassword}
                />
                <div className="mt-2">
                  <PasswordChecklist password={password} />
                </div>
              </div>

              {error && (
                <div
                  role="alert"
                  className="rounded-md border border-red-200 bg-red-50 px-3 py-2.5 text-[13px] text-red-700"
                >
                  {error}
                </div>
              )}

              <button
                type="submit"
                disabled={loading}
                className="inline-flex w-full items-center justify-center gap-2 rounded-full bg-red-500 px-6 py-3.5 text-[14px] font-semibold text-white transition-colors hover:bg-red-600 disabled:cursor-not-allowed disabled:opacity-60"
                style={{ boxShadow: "0 10px 24px -8px rgba(232,12,64,.45)" }}
              >
                {loading ? (
                  <>
                    <Spinner />
                    Creating account…
                  </>
                ) : (
                  <>
                    Create account
                    <span aria-hidden>→</span>
                  </>
                )}
              </button>
            </form>
          </div>

          <p
            className="mt-6 text-center font-mono uppercase text-ink-400"
            style={{ fontSize: "10.5px", letterSpacing: "0.14em" }}
          >
            By creating an account you agree to our{" "}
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

function Field({
  label,
  name,
  type,
  required,
  autoComplete,
  placeholder,
  value,
  onChange,
}: {
  label: string;
  name: string;
  type: string;
  required?: boolean;
  autoComplete?: string;
  placeholder?: string;
  value?: string;
  onChange?: (v: string) => void;
}) {
  return (
    <label className="block">
      <span className="mb-1.5 block text-[13px] font-semibold text-ink-900">
        {label}
      </span>
      <input
        name={name}
        type={type}
        required={required}
        autoComplete={autoComplete}
        placeholder={placeholder}
        value={value}
        onChange={onChange ? (e) => onChange(e.target.value) : undefined}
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

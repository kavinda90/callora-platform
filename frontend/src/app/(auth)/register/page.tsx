"use client";

import { register } from "@/app/actions/auth";
import { useRouter } from "next/navigation";
import { useState } from "react";
import Link from "next/link";
import Image from "next/image";
import PasswordChecklist from "@/components/password-checklist";
import { Button } from "@/components/ui/button";

export default function RegisterPage() {
  const router = useRouter();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [password, setPassword] = useState("");

  async function handleSubmit(formData: FormData) {
    setError("");
    setLoading(true);
    try {
      const result = await register(formData);
      if (result.explanation) {
        setError(result.explanation);
        return;
      }
      router.push("/verify-email-pending");
    } catch (err: any) {
      setError(err.message || "Registration failed. Please try again.");
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="min-h-screen bg-paper text-ink-900">
      <div className="grid min-h-screen lg:grid-cols-5">
        {/* ─── Brand panel (2/5) ─── */}
        <aside className="relative hidden overflow-hidden bg-ink-950 text-white lg:col-span-2 lg:flex lg:flex-col">
          <div
            aria-hidden
            className="pointer-events-none absolute -left-24 top-1/3 h-[520px] w-[520px] rounded-full"
            style={{
              background:
                "radial-gradient(circle, rgba(232,12,64,0.35), transparent 65%)",
            }}
          />
          <div
            aria-hidden
            className="pointer-events-none absolute -bottom-32 -right-24 h-[420px] w-[420px] rounded-full"
            style={{
              background:
                "radial-gradient(circle, rgba(232,12,64,0.18), transparent 70%)",
            }}
          />

          <div className="relative z-10 grid h-full grid-rows-[auto_1fr_auto] p-10 xl:p-14">
            <Link href="/" aria-label="Callora" className="inline-flex">
              <Image
                src="/callora-horizontal-on-dark.png"
                alt="Callora"
                width={150}
                height={28}
                priority
                className="h-[28px] w-auto"
              />
            </Link>

            <div className="flex flex-col justify-center">
              <span
                className="inline-flex items-center gap-2.5 font-mono uppercase text-red-400"
                style={{ fontSize: "11px", letterSpacing: "0.14em" }}
              >
                <span aria-hidden className="inline-block h-px w-[22px] bg-red-400" />
                The voice of connection
              </span>
              <h2
                className="mt-5 font-sans font-bold"
                style={{
                  fontSize: "clamp(30px, 3vw, 42px)",
                  lineHeight: 1.05,
                  letterSpacing: "-0.028em",
                }}
              >
                Your AI sales rep,
                <br />
                ready in minutes.
              </h2>
              <p className="mt-5 max-w-[34ch] text-[14.5px] leading-relaxed text-white/70">
                Find prospects, qualify them with AI, and place outbound calls
                that book real meetings — all from one platform.
              </p>

              <ul className="mt-8 space-y-3.5 text-[13.5px] text-white/80">
                {[
                  "14-day free trial. No credit card required.",
                  "Sandbox mode — test end-to-end without spending a cent.",
                  "Bidirectional CRM sync + real calendar booking.",
                ].map((item) => (
                  <li key={item} className="flex items-start gap-3">
                    <span
                      aria-hidden
                      className="mt-[7px] inline-block h-1.5 w-1.5 shrink-0 rounded-full bg-red-400"
                    />
                    <span>{item}</span>
                  </li>
                ))}
              </ul>
            </div>

            <p
              className="font-mono uppercase text-white/35"
              style={{ fontSize: "10.5px", letterSpacing: "0.14em" }}
            >
              By Redot Global · redot.global
            </p>
          </div>
        </aside>

        {/* ─── Form panel (3/5) ─── */}
        <section className="relative flex flex-col lg:col-span-3">
          {/* mobile-only top bar */}
          <header className="flex items-center justify-between px-6 pt-6 sm:px-10 lg:hidden">
            <Link href="/" aria-label="Callora" className="inline-flex">
              <Image
                src="/callora-horizontal.png"
                alt="Callora"
                width={130}
                height={24}
                priority
                className="h-[24px] w-auto"
              />
            </Link>
            <Link
              href="/login"
              className="font-mono uppercase text-ink-500 transition-colors hover:text-ink-900"
              style={{ fontSize: "11px", letterSpacing: "0.14em" }}
            >
              Sign in <span className="text-red-500">→</span>
            </Link>
          </header>

          {/* desktop sign-in link */}
          <div className="absolute right-8 top-6 hidden lg:block xl:right-12">
            <Link
              href="/login"
              className="font-mono uppercase text-ink-500 transition-colors hover:text-ink-900"
              style={{ fontSize: "11px", letterSpacing: "0.14em" }}
            >
              Already a member?
              <span className="ml-2 text-red-500">Sign in →</span>
            </Link>
          </div>

          <main className="flex flex-1 items-center justify-center px-6 py-10 sm:px-10 lg:px-14 lg:py-14">
            <div className="w-full max-w-[480px]">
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
                  fontSize: "clamp(30px, 3.5vw, 40px)",
                  lineHeight: 1.05,
                  letterSpacing: "-0.028em",
                }}
              >
                Create your account.
              </h1>
              <p className="mt-3 text-[14px] text-ink-600">
                Start your 14-day free trial. No credit card required.
              </p>

              <form className="mt-8 space-y-4" action={handleSubmit}>
                <div className="grid gap-4 sm:grid-cols-2">
                  <Field
                    label="Full name"
                    name="name"
                    type="text"
                    maxLength={80}
                    required
                    autoComplete="name"
                    placeholder="Jane Smith"
                  />
                  <Field
                    label="Company name"
                    name="orgName"
                    type="text"
                    maxLength={80}
                    required
                    placeholder="Acme Corp"
                  />
                </div>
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
                  <div className="mt-2.5">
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

                <Button
                  type="submit"
                  disabled={loading}
                  size="lg"
                  className="w-full"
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
                </Button>
              </form>

              <p
                className="mt-6 font-mono uppercase text-ink-400"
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
        </section>
      </div>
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
  maxLength,
  value,
  onChange,
}: {
  label: string;
  name: string;
  type: string;
  required?: boolean;
  autoComplete?: string;
  placeholder?: string;
  maxLength?: number;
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
        maxLength={maxLength}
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

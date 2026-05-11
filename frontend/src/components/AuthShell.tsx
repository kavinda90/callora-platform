import Link from "next/link";
import Image from "next/image";
import type { ReactNode } from "react";

/**
 * Shared shell for the auth pages (login, register, forgot-password,
 * reset-password, verify-email). Renders the floating brand header, the
 * soft red halo, and the centered eyebrow / title / subtitle / form slot.
 */
export function AuthShell({
  eyebrow,
  title,
  subtitle,
  topRight,
  children,
  legalFooter = true,
  formMaxWidth = "max-w-[420px]",
}: {
  eyebrow: string;
  title: ReactNode;
  subtitle?: ReactNode;
  topRight?: ReactNode;
  children: ReactNode;
  legalFooter?: boolean;
  formMaxWidth?: string;
}) {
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
        {topRight}
      </header>

      <main className="relative z-10 flex min-h-[calc(100vh-72px)] items-start justify-center px-6 py-12">
        <div className={`w-full ${formMaxWidth}`}>
          <div className="mb-8 text-center">
            <span
              className="inline-flex items-center gap-2.5 font-mono uppercase text-red-500"
              style={{ fontSize: "11px", letterSpacing: "0.14em" }}
            >
              <span aria-hidden className="inline-block h-px w-[22px] bg-red-500" />
              {eyebrow}
            </span>
            <h1
              className="mt-4 font-sans font-bold text-ink-900"
              style={{
                fontSize: "clamp(28px, 3.6vw, 36px)",
                lineHeight: 1.1,
                letterSpacing: "-0.028em",
              }}
            >
              {title}
            </h1>
            {subtitle && (
              <p className="mt-3 text-[14px] text-ink-600">{subtitle}</p>
            )}
          </div>

          <div className="rounded-2xl border border-ink-200 bg-white p-7 shadow-card">
            {children}
          </div>

          {legalFooter && (
            <p
              className="mt-6 text-center font-mono uppercase text-ink-400"
              style={{ fontSize: "10.5px", letterSpacing: "0.14em" }}
            >
              By continuing you agree to our{" "}
              <Link href="/terms" className="text-ink-700 hover:text-ink-900">
                Terms
              </Link>{" "}
              and{" "}
              <Link href="/privacy" className="text-ink-700 hover:text-ink-900">
                Privacy
              </Link>
            </p>
          )}
        </div>
      </main>
    </div>
  );
}

export function AuthTopLink({
  prefix,
  cta,
  href,
}: {
  prefix: string;
  cta: string;
  href: string;
}) {
  return (
    <Link
      href={href}
      className="font-mono uppercase text-ink-500 transition-colors hover:text-ink-900"
      style={{ fontSize: "11px", letterSpacing: "0.14em" }}
    >
      {prefix}
      <span className="ml-2 text-red-500">{cta} →</span>
    </Link>
  );
}

export function AuthSpinner() {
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

export function AuthField({
  label,
  name,
  type,
  required,
  autoComplete,
  placeholder,
  value,
  onChange,
  hint,
}: {
  label: string;
  name?: string;
  type: string;
  required?: boolean;
  autoComplete?: string;
  placeholder?: string;
  value?: string;
  onChange?: (v: string) => void;
  hint?: ReactNode;
}) {
  return (
    <label className="block">
      <div className="mb-1.5 flex items-center justify-between">
        <span className="text-[13px] font-semibold text-ink-900">{label}</span>
        {hint}
      </div>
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

export function AuthSubmit({
  loading,
  loadingLabel,
  label,
}: {
  loading: boolean;
  loadingLabel: string;
  label: string;
}) {
  return (
    <button
      type="submit"
      disabled={loading}
      className="inline-flex w-full items-center justify-center gap-2 rounded-full bg-red-500 px-6 py-3.5 text-[14px] font-semibold text-white transition-colors hover:bg-red-600 disabled:cursor-not-allowed disabled:opacity-60"
      style={{ boxShadow: "0 10px 24px -8px rgba(232,12,64,.45)" }}
    >
      {loading ? (
        <>
          <AuthSpinner />
          {loadingLabel}
        </>
      ) : (
        <>
          {label}
          <span aria-hidden>→</span>
        </>
      )}
    </button>
  );
}

export function AuthError({ children }: { children: ReactNode }) {
  return (
    <div
      role="alert"
      className="rounded-md border border-red-200 bg-red-50 px-3 py-2.5 text-[13px] text-red-700"
    >
      {children}
    </div>
  );
}

export function AuthSuccess({ children }: { children: ReactNode }) {
  return (
    <div
      role="status"
      className="rounded-md border border-success/20 bg-success/5 px-3 py-2.5 text-[13px] text-success"
    >
      {children}
    </div>
  );
}

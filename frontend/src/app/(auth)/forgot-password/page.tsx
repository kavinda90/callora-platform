"use client";

import { useState } from "react";
import Link from "next/link";
import { forgotPassword } from "@/app/actions/auth";
import {
  AuthShell,
  AuthTopLink,
  AuthField,
  AuthSubmit,
  AuthError,
  AuthSuccess,
} from "@/components/AuthShell";

export default function ForgotPasswordPage() {
  const [email, setEmail] = useState("");
  const [loading, setLoading] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const [error, setError] = useState("");

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError("");
    setLoading(true);
    try {
      const result = await forgotPassword(email);
      if (result.error) {
        setError(result.error);
        return;
      }
      setSubmitted(true);
    } catch (err: any) {
      setError(err.message || "Something went wrong. Please try again.");
    } finally {
      setLoading(false);
    }
  }

  return (
    <AuthShell
      eyebrow="Reset password"
      title="Forgot your password?"
      subtitle="Enter the email on your account and we'll send a reset link."
      topRight={
        <AuthTopLink
          prefix="Remembered it?"
          cta="Sign in"
          href="/login"
        />
      }
    >
      {submitted ? (
        <div className="space-y-4">
          <AuthSuccess>
            If that email is registered you&rsquo;ll receive a reset link
            shortly. Check your inbox (and spam).
          </AuthSuccess>
          <p className="text-center text-[13px]">
            <Link
              href="/login"
              className="font-semibold text-red-500 hover:text-red-600"
            >
              ← Back to sign in
            </Link>
          </p>
        </div>
      ) : (
        <form onSubmit={handleSubmit} className="space-y-4">
          <AuthField
            label="Email"
            type="email"
            required
            autoComplete="email"
            placeholder="you@company.com"
            value={email}
            onChange={setEmail}
          />

          {error && <AuthError>{error}</AuthError>}

          <AuthSubmit
            loading={loading}
            loadingLabel="Sending…"
            label="Send reset link"
          />
        </form>
      )}
    </AuthShell>
  );
}

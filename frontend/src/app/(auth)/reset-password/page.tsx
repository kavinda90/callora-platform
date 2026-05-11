"use client";

import { Suspense, useState } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { resetPassword } from "@/app/actions/auth";
import {
  AuthShell,
  AuthTopLink,
  AuthField,
  AuthSubmit,
  AuthError,
  AuthSuccess,
} from "@/components/AuthShell";

function ResetPasswordInner() {
  const searchParams = useSearchParams();
  const token = searchParams.get("token") ?? "";

  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [success, setSuccess] = useState(false);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError("");

    if (!token) {
      setError(
        "Missing reset token. Request a new reset link from the sign-in page.",
      );
      return;
    }
    if (newPassword.length < 8) {
      setError("Password must be at least 8 characters.");
      return;
    }
    if (newPassword !== confirmPassword) {
      setError("Passwords do not match.");
      return;
    }

    setLoading(true);
    try {
      await resetPassword(token, newPassword);
      setSuccess(true);
    } catch (err: any) {
      setError(err.message || "Failed to reset password.");
    } finally {
      setLoading(false);
    }
  }

  return (
    <AuthShell
      eyebrow="Reset password"
      title="Set a new password"
      subtitle="Choose a strong password you haven't used before."
      topRight={
        <AuthTopLink prefix="Remembered it?" cta="Sign in" href="/login" />
      }
    >
      {success ? (
        <div className="space-y-4">
          <AuthSuccess>Password updated successfully.</AuthSuccess>
          <p className="text-center text-[13px]">
            <Link
              href="/login"
              className="font-semibold text-red-500 hover:text-red-600"
            >
              Continue to sign in →
            </Link>
          </p>
        </div>
      ) : (
        <form onSubmit={handleSubmit} className="space-y-4">
          <AuthField
            label="New password"
            type="password"
            required
            autoComplete="new-password"
            placeholder="At least 8 characters"
            value={newPassword}
            onChange={setNewPassword}
          />
          <AuthField
            label="Confirm new password"
            type="password"
            required
            autoComplete="new-password"
            placeholder="Re-enter your password"
            value={confirmPassword}
            onChange={setConfirmPassword}
          />

          {error && <AuthError>{error}</AuthError>}

          <AuthSubmit
            loading={loading}
            loadingLabel="Updating…"
            label="Update password"
          />
        </form>
      )}
    </AuthShell>
  );
}

export default function ResetPasswordPage() {
  return (
    <Suspense fallback={<div className="min-h-screen bg-paper" />}>
      <ResetPasswordInner />
    </Suspense>
  );
}

"use server";

import { unstable_rethrow } from "next/navigation";
import { fetchWithAuth } from "@/lib/api";
import { clientIpHeader } from "@/lib/clientIp";
import { explained } from "@/lib/explained";

const TOO_MANY = "Too many requests from your network. Please try again later.";

const API_URL = process.env.API_URL || "http://backend:4000/api";

export async function register(data: FormData): Promise<{ success?: true; explanation?: string }> {
  const email = data.get("email") as string;
  const password = data.get("password") as string;
  const name = data.get("name") as string;
  const orgName = data.get("orgName") as string;

  if (!email || !password || !name || !orgName) {
    throw new Error("Missing required fields");
  }

  const result = await explained(
    fetchWithAuth("/auth/register", {
      method: "POST",
      headers: await clientIpHeader(),
      body: JSON.stringify({ email, password, name, orgName }),
    }),
  );
  if (result?.explanation) return { explanation: result.explanation as string };

  return { success: true };
}

export async function forgotPassword(email: string) {
  const res = await fetch(`${API_URL}/auth/forgot-password`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(await clientIpHeader()) },
    body: JSON.stringify({ email }),
    cache: "no-store",
  });
  // The backend always returns { success: true } even when the email is unknown,
  // so there is no error to surface to the user from a successful HTTP response.
  if (res.status === 429) return { error: TOO_MANY };
  if (!res.ok) {
    throw new Error("Something went wrong. Please try again.");
  }
  return { success: true };
}

export async function resetPassword(token: string, newPassword: string) {
  const res = await fetch(`${API_URL}/auth/reset-password`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(await clientIpHeader()) },
    body: JSON.stringify({ token, newPassword }),
    cache: "no-store",
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || "Failed to reset password");
  }
  return { success: true };
}

// Verifies an email-verification token. The verify-email endpoint is public
// (no auth required) so we hit the API directly rather than via the
// session-bound `fetchWithAuth` wrapper.
export async function verifyEmail(token: string, password: string) {
  if (!token) {
    return { error: "Missing verification token." };
  }

  const res = await fetch(`${API_URL}/auth/verify-email`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(await clientIpHeader()) },
    body: JSON.stringify({ token, password }),
    cache: "no-store",
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 429) return { error: TOO_MANY };
  if (data.error === "WRONG_PASSWORD") {
    return { error: data.message as string };
  }
  if (!res.ok) {
    // 400: this link will never work. Anything else can be tried again.
    return res.status === 400
      ? { error: (data.error as string) || "Verification failed.", linkInvalid: true }
      : { error: "Something went wrong. Please try again." };
  }
  return {
    success: true,
    redirect: data.redirect ?? "/onboarding",
  };
}

// Public resend — does not require a session. Always returns { ok: true } to
// avoid leaking whether an email is registered. Used by the verify-email-pending
// page when the user clicks "Resend" before logging in.
export async function resendVerificationEmailPublic(email: string) {
  try {
    const res = await fetch(`${API_URL}/auth/resend-verification`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(await clientIpHeader()) },
      body: JSON.stringify({ email }),
      cache: "no-store",
    });
    if (res.status === 429) return { error: TOO_MANY };
    if (!res.ok) return { error: "We couldn't send the email. Please try again." };
    return { ok: true };
  } catch (err: unknown) {
    return {
      error:
        err instanceof Error ? err.message : "Failed to resend verification email.",
    };
  }
}

// Requests a new verification email for the currently authenticated user.
// Backend: POST /api/auth/resend-verify (auth-service). Returns
// `{ ok, alreadyVerified? }` on success or `{ error }` on failure.
export async function resendVerificationEmail() {
  try {
    const data = await explained(
      fetchWithAuth("/auth/resend-verify", {
        method: "POST",
        body: JSON.stringify({}),
      }),
    );
    if (data?.explanation) return { error: data.explanation as string };
    return {
      ok: true,
      alreadyVerified: Boolean(data?.alreadyVerified),
    };
  } catch (err: unknown) {
    unstable_rethrow(err);
    return {
      error:
        err instanceof Error
          ? err.message
          : "Failed to resend verification email.",
    };
  }
}

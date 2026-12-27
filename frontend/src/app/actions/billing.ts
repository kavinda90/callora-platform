"use server";

import { unstable_rethrow } from "next/navigation";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { endSessionIfDead } from "@/lib/deadSession";
import { UNKNOWN_OUTCOME, type TopupRequest, type TopupResult } from "@/lib/topupKey";

const API_URL = process.env.API_URL || "http://backend:4000/api";

async function token(): Promise<string | null> {
  const session: any = await getServerSession(authOptions);
  return session?.user?.accessToken ?? null;
}

export interface CreditsSummary {
  balanceCents: number;
  autoRechargeEnabled: boolean;
  autoRechargeThresholdCents: number;
  autoRechargeAmountCents: number;
  hasPaymentMethod: boolean;
}

export interface CreditTransaction {
  id: string;
  kind: string;
  display: string;
  amountCents: number;
  balanceAfterCents: number;
  ref: string | null;
  createdAt: string;
}

export interface TransactionsPage {
  transactions: CreditTransaction[];
  nextCursor: string | null;
}

/** Fetches the caller's PAYG credit summary. Returns null on auth/network failure. */
export async function getCredits(): Promise<CreditsSummary | null> {
  const t = await token();
  if (!t) return null;
  try {
    const res = await fetch(`${API_URL}/billing/credits`, {
      headers: { Authorization: `Bearer ${t}` },
      cache: "no-store",
    });
    await endSessionIfDead(res);
    if (!res.ok) return null;
    return (await res.json()) as CreditsSummary;
  } catch (err) {
    unstable_rethrow(err);
    return null;
  }
}

export async function getTransactions(
  cursor?: string,
  limit = 50
): Promise<TransactionsPage | null> {
  const t = await token();
  if (!t) return null;
  const params = new URLSearchParams();
  if (cursor) params.set("cursor", cursor);
  params.set("limit", String(limit));
  try {
    const res = await fetch(
      `${API_URL}/billing/credits/transactions?${params.toString()}`,
      {
        headers: { Authorization: `Bearer ${t}` },
        cache: "no-store",
      }
    );
    await endSessionIfDead(res);
    if (!res.ok) return null;
    return (await res.json()) as TransactionsPage;
  } catch (err) {
    unstable_rethrow(err);
    return null;
  }
}

/**
 * Names who the browser's stored top-up key belongs to, so that it never carries
 * over to another organisation or user. Null when signed out.
 */
export async function getTopupScope(): Promise<string | null> {
  const session = await getServerSession(authOptions);
  const user = session?.user;
  return user?.organizationId ? `${user.organizationId}:${user.id}` : null;
}

/**
 * Charges the saved card. `key` identifies the attempt: the server charges it at
 * most once, so send the same key until the outcome is known (CAL-091). Returns
 * a result for every expected answer; only a dead session redirects.
 */
export async function addCredits({
  key,
  amountCents,
  firstTopUp,
}: TopupRequest): Promise<TopupResult> {
  try {
    const t = await token();
    if (!t) return { status: "refused", error: "Please sign in again." };
    const res = await fetch(`${API_URL}/billing/credits/topup`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${t}`,
        "Content-Type": "application/json",
      },
      cache: "no-store",
      signal: AbortSignal.timeout(30_000),
      body: JSON.stringify({ amountCents, key, firstTopUp }),
    });
    await endSessionIfDead(res);
    const data: unknown = await res.json().catch(() => null);
    return topupResult(res.status, data);
  } catch (err) {
    unstable_rethrow(err);
    return { status: "unknown", error: UNKNOWN_OUTCOME };
  }
}

function topupResult(httpStatus: number, body: unknown): TopupResult {
  const data = (typeof body === "object" && body !== null ? body : {}) as Record<string, unknown>;
  const text = (value: unknown) => (typeof value === "string" && value ? value : undefined);
  const error = text(data.error);
  const explanation = text(data.explanation);

  if (httpStatus === 200 && data.status === "succeeded") {
    return { status: "succeeded", alreadyApplied: data.alreadyApplied === true };
  }
  if (httpStatus === 422 && (data.status === "declined" || data.status === "expired")) {
    return { status: data.status, error: error ?? "The payment didn't go through. You weren't charged." };
  }
  if (httpStatus === 409 && error === "topup_amount_mismatch") {
    return { status: "amount_mismatch", error: explanation ?? "The amount changed. Please try again." };
  }
  if (httpStatus === 409 && error === "topup_unfinished") {
    const { key, amountCents } = data;
    if (typeof key === "string" && typeof amountCents === "number") {
      return {
        status: "unfinished",
        key,
        amountCents,
        error: explanation ?? "An earlier payment isn't confirmed yet.",
      };
    }
  }
  if (httpStatus === 202) return { status: "pending", error: error ?? UNKNOWN_OUTCOME };
  if (httpStatus === 402) {
    return {
      status: "refused",
      error: explanation ?? "Your account can't make payments right now. Please contact support.",
    };
  }
  if (httpStatus === 403) return { status: "refused", error: "Only an admin can add credit." };
  if (httpStatus >= 400 && httpStatus < 500 && httpStatus !== 409) {
    const noCard = error?.startsWith("No payment method");
    return {
      status: "refused",
      error:
        explanation ??
        (noCard ? "No card is saved yet. Add a card first." : (error ?? "The payment couldn't be started.")),
    };
  }
  return { status: "unknown", error: UNKNOWN_OUTCOME };
}

export async function updateAutoRecharge(args: {
  enabled: boolean;
  thresholdCents: number;
  amountCents: number;
}): Promise<{ ok: boolean; error?: string }> {
  const t = await token();
  if (!t) return { ok: false, error: "Not authenticated" };
  try {
    const res = await fetch(`${API_URL}/billing/credits/auto-recharge`, {
      method: "PATCH",
      headers: {
        Authorization: `Bearer ${t}`,
        "Content-Type": "application/json",
      },
      cache: "no-store",
      body: JSON.stringify(args),
    });
    await endSessionIfDead(res);
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      return { ok: false, error: data?.error ?? `HTTP ${res.status}` };
    }
    return { ok: true };
  } catch (err: any) {
    unstable_rethrow(err);
    return { ok: false, error: err?.message ?? "Update failed" };
  }
}

/** Mints a fresh SetupIntent so the customer can replace their card. */
export async function createSetupIntentForUpdate(): Promise<{
  clientSecret: string | null;
  error?: string;
}> {
  const t = await token();
  if (!t) return { clientSecret: null, error: "Not authenticated" };
  try {
    const res = await fetch(`${API_URL}/billing/credits/setup-intent`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${t}`,
        "Content-Type": "application/json",
      },
      cache: "no-store",
      body: "{}",
    });
    await endSessionIfDead(res);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      return { clientSecret: null, error: data?.error ?? `HTTP ${res.status}` };
    }
    return { clientSecret: data?.clientSecret ?? null };
  } catch (err: any) {
    unstable_rethrow(err);
    return { clientSecret: null, error: err?.message ?? "Setup-intent failed" };
  }
}

export async function attachPaymentMethod(
  paymentMethodId: string
): Promise<{ ok: boolean; error?: string }> {
  const t = await token();
  if (!t) return { ok: false, error: "Not authenticated" };
  try {
    const res = await fetch(`${API_URL}/billing/credits/payment-method`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${t}`,
        "Content-Type": "application/json",
      },
      cache: "no-store",
      body: JSON.stringify({ paymentMethodId }),
    });
    await endSessionIfDead(res);
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      return { ok: false, error: data?.error ?? `HTTP ${res.status}` };
    }
    return { ok: true };
  } catch (err: any) {
    unstable_rethrow(err);
    return { ok: false, error: err?.message ?? "Attach failed" };
  }
}

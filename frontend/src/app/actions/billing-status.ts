"use server";

import { unstable_rethrow } from "next/navigation";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { endSessionIfDead } from "@/lib/deadSession";

const API_URL = process.env.API_URL || "http://backend:4000/api";

async function sessionToken(): Promise<string | undefined> {
  const session = await getServerSession(authOptions);
  return session?.user?.accessToken;
}

/** Ends a dead session by redirecting, so callers must `unstable_rethrow`. */
async function callApi(token: string, method: "GET" | "POST", path: string) {
  const res = await fetch(`${API_URL}${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: method === "POST" ? "{}" : undefined,
    cache: "no-store",
    signal: AbortSignal.timeout(15_000),
  });
  await endSessionIfDead(res);
  const data: unknown = await res.json().catch(() => null);
  const body =
    typeof data === "object" && data !== null ? (data as Record<string, unknown>) : {};
  return { status: res.status, body };
}

export interface BillingStatus {
  orgStatus: string | null;
  /** Paused because the free trial is over; nothing is owed. */
  trialEnded?: boolean;
  dunning: {
    status: string;
    attempt: number;
    nextActionAt: string;
    invoiceId: string;
    amountDueCents: number | null;
    currency: string | null;
    firstFailedAt: string;
    lastEmailSentAt: string | null;
  } | null;
  // Phase 5 Agent M7 — PAYG balance + flags surfaced for the LowCredit /
  // NoCredit banners. These fields are missing on responses from older
  // backend builds; treat as `0` / absent in that case.
  balanceCents?: number;
  lowBalanceThresholdCents?: number;
  payg?: {
    isLowBalance: boolean;
    isOutOfCredits: boolean;
  };
}

/**
 * Fetches the caller's org status + dunning state from `/api/me/status`.
 * Uses the permissive backend endpoint that allows PAST_DUE/SUSPENDED orgs
 * through, which is required to render the failed-payment banner.
 *
 * Returns null when the user is unauthenticated or the call fails — callers
 * should treat null as "no banner".
 */
export async function getBillingStatus(): Promise<BillingStatus | null> {
  const session: any = await getServerSession(authOptions);
  const token = session?.user?.accessToken;
  if (!token) return null;

  try {
    const res = await fetch(`${API_URL}/me/status`, {
      headers: { Authorization: `Bearer ${token}` },
      cache: "no-store",
      signal: AbortSignal.timeout(15_000),
    });
    await endSessionIfDead(res);
    if (!res.ok) return null;
    return (await res.json()) as BillingStatus;
  } catch (err) {
    unstable_rethrow(err);
    return null;
  }
}

/** Triggers stripe.invoices.pay() against the caller's open dunning state. */
export async function payDunningNow(): Promise<{ paid: boolean; error?: string }> {
  const session: any = await getServerSession(authOptions);
  const token = session?.user?.accessToken;
  if (!token) return { paid: false, error: "Not authenticated" };

  const res = await fetch(`${API_URL}/billing/dunning/pay-now`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    cache: "no-store",
    body: "{}",
  });
  await endSessionIfDead(res);
  let data: any = null;
  try {
    data = await res.json();
  } catch {
    /* ignore */
  }
  if (!res.ok) {
    return { paid: false, error: data?.error ?? `HTTP ${res.status}` };
  }
  return { paid: !!data?.paid };
}

const PORTAL_FAILED = "We couldn't open the billing portal. Please try again later.";

/** Opens a Stripe Customer Portal session and returns its redirect URL. */
export async function openBillingPortal(): Promise<{ url: string | null; error?: string }> {
  const token = await sessionToken();
  if (!token) return { url: null, error: "Please sign in again." };

  try {
    const { status, body } = await callApi(token, "POST", "/billing/portal");
    if (status === 200 && typeof body.url === "string") return { url: body.url };
    if (status === 403) {
      return { url: null, error: "Only an admin of your organisation can open the billing portal." };
    }
    return { url: null, error: PORTAL_FAILED };
  } catch (err) {
    unstable_rethrow(err);
    return { url: null, error: PORTAL_FAILED };
  }
}

export type BlockedStatus = "PAST_DUE" | "SUSPENDED";

/**
 * Whether the dashboard is closed to this user for an overdue or suspended
 * account. (CAL-071) Read from `/settings`, not `/me/status`: that one returns
 * the stored status, so a half-deleted organisation would look overdue.
 * Null also when the API gives no answer.
 */
export async function getBlockedStatus(): Promise<BlockedStatus | null> {
  const token = await sessionToken();
  if (!token) return null;

  try {
    const { status, body } = await callApi(token, "GET", "/settings");
    if (status !== 402) return null;
    return body.status === "PAST_DUE" || body.status === "SUSPENDED" ? body.status : null;
  } catch (err) {
    unstable_rethrow(err);
    return null;
  }
}

export interface OwedInvoice {
  id: string;
  number: string | null;
  /** In the currency's smallest unit. */
  amountRemaining: number;
  currency: string;
  createdAt: string;
  /** Stripe's page for paying it. It opens without a login: never log it. */
  payUrl: string | null;
}

export type Owed =
  /** The API answered. An empty list means nothing unpaid was found. */
  | { kind: "answered"; invoices: OwedInvoice[]; hasMore: boolean }
  | { kind: "not-admin" }
  /** No usable answer. This says nothing about what is owed. */
  | { kind: "unavailable" };

function parseInvoice(value: unknown): OwedInvoice | null {
  if (typeof value !== "object" || value === null) return null;
  const v = value as Record<string, unknown>;
  if (
    typeof v.id !== "string" ||
    typeof v.amountRemaining !== "number" ||
    typeof v.currency !== "string" ||
    typeof v.createdAt !== "string"
  ) {
    return null;
  }
  return {
    id: v.id,
    number: typeof v.number === "string" ? v.number : null,
    amountRemaining: v.amountRemaining,
    currency: v.currency,
    createdAt: v.createdAt,
    payUrl: typeof v.payUrl === "string" && v.payUrl.startsWith("https://") ? v.payUrl : null,
  };
}

/** The organisation's unpaid invoices. Admins only. */
export async function getOwed(): Promise<Owed> {
  const token = await sessionToken();
  if (!token) return { kind: "unavailable" };

  try {
    const { status, body } = await callApi(token, "GET", "/billing/owed");
    if (status === 403) return { kind: "not-admin" };
    if (status !== 200 || !Array.isArray(body.invoices)) return { kind: "unavailable" };

    const invoices: OwedInvoice[] = [];
    for (const item of body.invoices) {
      const invoice = parseInvoice(item);
      // Leaving one out would understate the debt.
      if (!invoice) return { kind: "unavailable" };
      invoices.push(invoice);
    }
    const hasMore = body.hasMore === true;
    if (invoices.length === 0 && hasMore) return { kind: "unavailable" };
    return { kind: "answered", invoices, hasMore };
  } catch (err) {
    unstable_rethrow(err);
    return { kind: "unavailable" };
  }
}

export type SyncResult =
  | {
      ok: true;
      /** False when there is no stored subscription to check with Stripe. */
      synced: boolean;
      orgStatus: string | null;
    }
  | { ok: false; reason: "not-admin" | "busy" | "failed" };

/** Has the API re-read the subscription from Stripe. Charges nothing. */
export async function syncBilling(): Promise<SyncResult> {
  const token = await sessionToken();
  if (!token) return { ok: false, reason: "failed" };

  try {
    const { status, body } = await callApi(token, "POST", "/billing/sync");
    if (status === 200 && typeof body.synced === "boolean") {
      return {
        ok: true,
        synced: body.synced,
        orgStatus: typeof body.orgStatus === "string" ? body.orgStatus : null,
      };
    }
    if (status === 403) return { ok: false, reason: "not-admin" };
    return { ok: false, reason: status === 429 ? "busy" : "failed" };
  } catch (err) {
    unstable_rethrow(err);
    return { ok: false, reason: "failed" };
  }
}

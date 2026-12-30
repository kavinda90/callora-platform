"use server";

import { revalidatePath } from "next/cache";
import { unstable_rethrow } from "next/navigation";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { endSessionIfDead } from "@/lib/deadSession";

const API_URL = process.env.API_URL || "http://backend:4000/api";

export type PaidTier = "STARTER" | "PRO" | "ENTERPRISE";
type Kind = "upgrade" | "downgrade";

/** Amounts are in the currency's smallest unit. */
export interface PlanStatus {
  current: { tier: PaidTier; name: string; amount: number; currency: string };
  interval: string;
  periodEnd: string;
  cancelsAt: string | null;
  scheduled: { name: string | null; at: string } | null;
  options: { tier: PaidTier; name: string; amount: number; kind: Kind; limits: PlanLimits }[];
}

/** What a plan allows in a month. Null: no limit. */
export interface PlanLimits {
  calls: number;
  minutes: number | null;
  leads: number;
  searches: number | null;
  aiTokens: number | null;
  emails: number | null;
  people: number | null;
}

interface PreviewBase {
  tier: PaidTier;
  name: string;
  newAmount: number;
  currency: string;
  periodEnd: string;
}
export type PlanPreview = PreviewBase &
  ({ kind: "downgrade" } | { kind: "upgrade"; prorationDate: number; amountDue: number });

type Answer<T> = { data: T } | { error: string };

const FAILED = "Something went wrong. Please reload the page and check your plan before you try again.";

async function call<T>(method: "GET" | "POST", path: string, body?: object): Promise<Answer<T>> {
  const session = await getServerSession(authOptions);
  const token = session?.user?.accessToken;
  if (!token) return { error: "Please sign in again." };
  try {
    const res = await fetch(`${API_URL}/billing${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: method === "POST" ? JSON.stringify(body ?? {}) : undefined,
      cache: "no-store",
      // A payment can take a while, and giving up would hide its result.
      signal: AbortSignal.timeout(path === "/plan/change" ? 90_000 : path === "/plan/keep" ? 45_000 : 15_000),
    });
    await endSessionIfDead(res);
    const data = await res.json().catch(() => null);
    if (res.ok && data) return { data: data as T };
    return { error: typeof data?.message === "string" ? data.message : FAILED };
  } catch (err) {
    unstable_rethrow(err);
    return { error: FAILED };
  }
}

/** A plan to buy for the first time. */
export interface PlanChoice {
  tier: PaidTier;
  name: string;
  priceCents: number;
  limits: PlanLimits;
}

/** Null if the user isn't an admin or the API gives no answer. */
export async function getPlanStatus(): Promise<PlanStatus | { current: null; choices: PlanChoice[] } | null> {
  const answer = await call<PlanStatus | { current: null; choices: PlanChoice[] }>("GET", "/plan");
  return "data" in answer ? answer.data : null;
}

/** Stripe's page for buying a first plan. Nothing is charged before the customer pays there. */
export async function startCheckout(planTier: PaidTier): Promise<Answer<{ url: string }>> {
  return call("POST", "/checkout", { planTier });
}

export async function previewPlanChange(planTier: PaidTier): Promise<Answer<PlanPreview>> {
  return call("POST", "/plan/preview", { planTier });
}

/** Does what `preview` showed. The API refuses if the price is another by now. */
export async function changePlan(preview: PlanPreview): Promise<Answer<unknown>> {
  const answer = await call(
    "POST",
    "/plan/change",
    preview.kind === "upgrade"
      ? { kind: "upgrade", planTier: preview.tier, prorationDate: preview.prorationDate, amountDue: preview.amountDue }
      : { kind: "downgrade", planTier: preview.tier }
  );
  revalidatePath("/billing");
  return answer;
}

export async function keepCurrentPlan(): Promise<Answer<unknown>> {
  const answer = await call("POST", "/plan/keep");
  revalidatePath("/billing");
  return answer;
}

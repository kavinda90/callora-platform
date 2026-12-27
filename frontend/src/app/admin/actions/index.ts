"use server";

import { revalidatePath } from "next/cache";
import { unstable_rethrow } from "next/navigation";
import { explained } from "@/lib/explained";
import { platformFetch } from "@/lib/platformApi";

/* ------------------------------------------------------------------ */
/* Phone number pool                                                  */
/* ------------------------------------------------------------------ */

export async function addPoolNumberAction(formData: FormData) {
  const areaCode = String(formData.get("areaCode") || "").trim() || undefined;
  await platformFetch("/numbers/pool", {
    method: "POST",
    body: JSON.stringify({ areaCode }),
  });
  revalidatePath("/admin/numbers");
}

export async function rotatePoolNumberAction(formData: FormData) {
  const id = String(formData.get("id") || "");
  if (!id) return;
  await platformFetch(`/numbers/pool/${encodeURIComponent(id)}/rotate`, {
    method: "POST",
  });
  revalidatePath("/admin/numbers");
}

/* ------------------------------------------------------------------ */
/* Spend cap                                                          */
/* ------------------------------------------------------------------ */

export async function updateSpendCapAction(formData: FormData) {
  const orgId = String(formData.get("orgId") || "");
  if (!orgId) return;
  const dailyRaw = formData.get("dailyCapCents");
  const monthlyRaw = formData.get("monthlyCapCents");
  const body: Record<string, number> = {};
  if (dailyRaw !== null && dailyRaw !== "") body.dailyCapCents = Number(dailyRaw);
  if (monthlyRaw !== null && monthlyRaw !== "")
    body.monthlyCapCents = Number(monthlyRaw);
  await platformFetch(`/spend-cap/${encodeURIComponent(orgId)}`, {
    method: "PATCH",
    body: JSON.stringify(body),
  });
  revalidatePath(`/spend-caps`);
}

/* ------------------------------------------------------------------ */
/* Concurrency                                                        */
/* ------------------------------------------------------------------ */

export async function updateConcurrencyAction(
  orgId: string,
  change: { callConcurrency?: number; emailConcurrency?: number; clearThrottle?: boolean }
): Promise<{ ok: boolean }> {
  let ok = true;
  try {
    await platformFetch(`/concurrency/${encodeURIComponent(orgId)}`, {
      method: "PATCH",
      body: JSON.stringify(change),
    });
  } catch (err) {
    unstable_rethrow(err);
    ok = false;
  }
  revalidatePath("/admin/concurrency");
  return { ok };
}

/* ------------------------------------------------------------------ */
/* Anomaly unsuspend                                                  */
/* ------------------------------------------------------------------ */

export async function unsuspendOrgAction(formData: FormData) {
  const orgId = String(formData.get("orgId") || "");
  if (!orgId) return;
  await platformFetch(`/risk/unsuspend/${encodeURIComponent(orgId)}`, {
    method: "POST",
    body: JSON.stringify({}),
  });
  revalidatePath("/admin/anomalies");
}

/* ------------------------------------------------------------------ */
/* DNC list                                                           */
/* ------------------------------------------------------------------ */

export type DncResult = { explanation: string } | { blocked: string[] };

export async function addDncAction(
  _previous: DncResult | null,
  formData: FormData
): Promise<DncResult> {
  const phoneE164 = String(formData.get("phoneE164") || "");
  const source = String(formData.get("source") || "manual").trim();
  const result = await explained(platformFetch("/dnc", {
    method: "POST",
    body: JSON.stringify({ phoneE164, source }),
  }));
  if (result.explanation) return { explanation: result.explanation };
  revalidatePath("/admin/dnc");
  return { blocked: result.blocked };
}

export async function removeDncAction(formData: FormData) {
  const phone = String(formData.get("phone") || "");
  if (!phone) return;
  await platformFetch(`/dnc/${encodeURIComponent(phone)}`, {
    method: "DELETE",
  });
  revalidatePath("/admin/dnc");
}

/* ------------------------------------------------------------------ */
/* Platform secrets                                                   */
/* ------------------------------------------------------------------ */

export async function saveSecret(
  key: string,
  value: string
): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    await platformFetch(`/secrets/${encodeURIComponent(key)}`, {
      method: "PUT",
      body: JSON.stringify({ value }),
    });
    revalidatePath("/admin/secrets");
    return { ok: true };
  } catch (err: any) {
    return { ok: false, error: err?.message ?? "Save failed" };
  }
}

export async function deleteSecret(
  key: string
): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    await platformFetch(`/secrets/${encodeURIComponent(key)}`, {
      method: "DELETE",
    });
    revalidatePath("/admin/secrets");
    return { ok: true };
  } catch (err: any) {
    return { ok: false, error: err?.message ?? "Delete failed" };
  }
}

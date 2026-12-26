"use server";

import { revalidatePath } from "next/cache";
import { fetchWithAuth } from "@/lib/api";
import { explained } from "@/lib/explained";

const BASE = "/call-config";

// Availability ----------------------------------------------------------
export async function listAvailability() {
  return fetchWithAuth(`${BASE}/availability`);
}
export async function createAvailability(input: {
  weekday: number;
  startTime: string;
  endTime: string;
  slotMinutes?: number;
  minLeadMinutes?: number;
  timezone?: string;
}) {
  const r = await fetchWithAuth(`${BASE}/availability`, {
    method: "POST",
    body: JSON.stringify(input),
  });
  revalidatePath("/call-config");
  return r;
}
export async function deleteAvailability(id: string) {
  const r = await fetchWithAuth(`${BASE}/availability/${id}`, { method: "DELETE" });
  revalidatePath("/call-config");
  return r;
}

// Pricing ---------------------------------------------------------------
export async function listPricing() {
  return fetchWithAuth(`${BASE}/pricing`);
}
export async function createPricing(input: {
  sku: string;
  name: string;
  description?: string | null;
  priceCents: number;
  currency?: string;
  tags?: string[];
}) {
  const r = await fetchWithAuth(`${BASE}/pricing`, {
    method: "POST",
    body: JSON.stringify(input),
  });
  revalidatePath("/call-config");
  return r;
}
export async function deletePricing(id: string) {
  const r = await fetchWithAuth(`${BASE}/pricing/${id}`, { method: "DELETE" });
  revalidatePath("/call-config");
  return r;
}

// Escalation ------------------------------------------------------------
export async function listEscalation() {
  return fetchWithAuth(`${BASE}/escalation`);
}
export async function createEscalation(input: {
  phoneE164: string;
  label?: string | null;
  weekdays?: number[];
  startTime?: string | null;
  endTime?: string | null;
  timezone?: string;
  priority?: number;
}) {
  const r = await fetchWithAuth(`${BASE}/escalation`, {
    method: "POST",
    body: JSON.stringify(input),
  });
  revalidatePath("/call-config");
  return r;
}
export async function deleteEscalation(id: string) {
  const r = await fetchWithAuth(`${BASE}/escalation/${id}`, { method: "DELETE" });
  revalidatePath("/call-config");
  return r;
}

// Read-only views -------------------------------------------------------
export async function listBookings() {
  return fetchWithAuth(`${BASE}/bookings`);
}
export async function listToolEvents(tool?: string) {
  const qs = tool ? `?tool=${encodeURIComponent(tool)}` : "";
  return fetchWithAuth(`${BASE}/tool-events${qs}`);
}

// Wave F3 — Prompt A/B variants -----------------------------------------
export async function listPromptVariants() {
  return fetchWithAuth(`${BASE}/prompts`);
}
export async function createPromptVariant(input: {
  name: string;
  body: string;
  industry?: string | null;
  persona?: string | null;
  status?: "DRAFT" | "ACTIVE" | "PAUSED" | "WINNER" | "LOSER" | "ARCHIVED";
  weight?: number;
}) {
  const r = await fetchWithAuth(`${BASE}/prompts`, {
    method: "POST",
    body: JSON.stringify(input),
  });
  revalidatePath("/call-config");
  return r;
}
export async function updatePromptVariant(
  id: string,
  input: Partial<{ name: string; body: string; industry: string | null; persona: string | null; status: string; weight: number }>,
) {
  const r = await fetchWithAuth(`${BASE}/prompts/${id}`, {
    method: "PATCH",
    body: JSON.stringify(input),
  });
  revalidatePath("/call-config");
  return r;
}
export async function deletePromptVariant(id: string) {
  const r = await fetchWithAuth(`${BASE}/prompts/${id}`, { method: "DELETE" });
  revalidatePath("/call-config");
  return r;
}

// Wave F3 — Calendar provider connections -------------------------------
export async function listCalendarConnections() {
  return fetchWithAuth(`${BASE}/calendar/connections`);
}
export async function startCalendarConnect(provider: "GOOGLE" | "OUTLOOK") {
  return fetchWithAuth(`${BASE}/calendar/connect`, {
    method: "POST",
    body: JSON.stringify({ provider }),
  });
}
export async function deleteCalendarConnection(id: string) {
  const r = await fetchWithAuth(`${BASE}/calendar/connections/${id}`, { method: "DELETE" });
  revalidatePath("/call-config");
  return r;
}

// Wave F4 — Local presence numbers ----------------------------------------
export async function listLocalPresence() {
  return fetchWithAuth(`${BASE}/local-presence`);
}
export async function createLocalPresence(input: {
  vapiPhoneNumberId: string;
  e164: string;
  areaCode: string;
  state?: string | null;
}) {
  const r = await fetchWithAuth(`${BASE}/local-presence`, {
    method: "POST",
    body: JSON.stringify(input),
  });
  revalidatePath("/call-config");
  return r;
}
export async function updateLocalPresence(id: string, input: { status?: "ACTIVE" | "PAUSED" | "RELEASED" }) {
  const r = await fetchWithAuth(`${BASE}/local-presence/${id}`, {
    method: "PATCH",
    body: JSON.stringify(input),
  });
  revalidatePath("/call-config");
  return r;
}
export async function deleteLocalPresence(id: string) {
  const r = await fetchWithAuth(`${BASE}/local-presence/${id}`, { method: "DELETE" });
  revalidatePath("/call-config");
  return r;
}

// Wave F4 — Transcript RAG search -----------------------------------------
export async function searchTranscripts(q: string, outcome?: "WON" | "LOST" | "OPEN" | "UNKNOWN", k = 10) {
  const params = new URLSearchParams({ q, k: String(k) });
  if (outcome) params.set("outcome", outcome);
  return explained(fetchWithAuth(`${BASE}/transcript-search?${params.toString()}`));
}
export async function reindexTranscript(callLogId: string) {
  return fetchWithAuth(`${BASE}/transcript-search/reindex/${callLogId}`, { method: "POST" });
}

// Wave F6 — Real-time signals + reputation ----------------------------
export async function listCallSignals(kind?: string) {
  const qs = kind ? `?kind=${encodeURIComponent(kind)}` : "";
  return fetchWithAuth(`${BASE}/signals${qs}`);
}
export async function getNumberReputation(id: string) {
  return fetchWithAuth(`${BASE}/local-presence/${id}/reputation`);
}
export async function quarantineNumber(id: string) {
  const r = await fetchWithAuth(`${BASE}/local-presence/${id}/quarantine`, { method: "POST" });
  revalidatePath("/call-config");
  return r;
}
export async function releaseQuarantine(id: string) {
  const r = await fetchWithAuth(`${BASE}/local-presence/${id}/release-quarantine`, { method: "POST" });
  revalidatePath("/call-config");
  return r;
}

// Wave F7 — Shadow runs --------------------------------------------------
export async function listShadowRuns() {
  return fetchWithAuth(`${BASE}/shadow-runs`);
}
export async function startShadowRun(input: {
  variantId: string;
  daysBack?: number;
  filterIndustry?: string | null;
  filterPersona?: string | null;
  sampleSize?: number;
}) {
  const r = await explained(fetchWithAuth(`${BASE}/shadow-runs`, {
    method: "POST",
    body: JSON.stringify(input),
  }));
  if (r.explanation) return r;
  revalidatePath("/call-config");
  return r;
}
export async function getShadowRun(id: string) {
  return fetchWithAuth(`${BASE}/shadow-runs/${id}`);
}

"use server";

import { revalidatePath } from "next/cache";
import { fetchWithAuth } from "@/lib/api";
import { explained } from "@/lib/explained";

const DOMAINS = "/cold-email/domains";
const SENDERS = "/cold-email/senders";
const SEQS = "/cold-email/sequences";

// =====================================================================
// Domains
// =====================================================================

export async function listColdDomains() {
  return fetchWithAuth(DOMAINS);
}

export async function getColdDomain(id: string) {
  return fetchWithAuth(`${DOMAINS}/${id}`);
}

export async function createColdDomain(input: {
  domain: string;
  warmupRampPerDay?: number;
  dailyCapTarget?: number;
}) {
  const r = await explained(
    fetchWithAuth(DOMAINS, {
      method: "POST",
      body: JSON.stringify(input),
    }),
  );
  revalidatePath("/cold-email/domains");
  return r;
}

export async function deleteColdDomain(id: string): Promise<{ explanation?: string }> {
  const r = await explained(fetchWithAuth(`${DOMAINS}/${id}`, { method: "DELETE" }));
  if (r?.explanation) return { explanation: r.explanation };
  revalidatePath("/cold-email/domains");
  return {};
}

export type ColdDomainVerifyResult =
  | { explanation: string }
  | { explanation?: never; outcome: "verified" | "waiting" | "gone" | "cooldown" | "suspended" };

export async function verifyColdDomain(id: string): Promise<ColdDomainVerifyResult> {
  const r = await explained(fetchWithAuth(`${DOMAINS}/${id}/verify`, { method: "POST" }));
  if (r.explanation) return r;
  revalidatePath(`/cold-email/domains/${id}`);
  revalidatePath("/cold-email/domains");
  return r;
}

export async function addColdSender(
  domainId: string,
  input: {
    fromEmail: string;
    fromName: string;
    replyToEmail?: string | null;
    signatureHtml?: string | null;
    dailyCap?: number;
  }
) {
  const r = await fetchWithAuth(`${DOMAINS}/${domainId}/senders`, {
    method: "POST",
    body: JSON.stringify(input),
  });
  revalidatePath(`/cold-email/domains/${domainId}`);
  return r;
}

export async function patchColdSender(
  id: string,
  patch: Partial<{
    fromName: string;
    replyToEmail: string | null;
    signatureHtml: string | null;
    status: "ACTIVE" | "PAUSED";
    dailyCap: number;
  }>
) {
  const r = await fetchWithAuth(`${SENDERS}/${id}`, {
    method: "PATCH",
    body: JSON.stringify(patch),
  });
  revalidatePath("/cold-email/domains");
  return r;
}

export async function deleteColdSender(id: string) {
  const r = await fetchWithAuth(`${SENDERS}/${id}`, { method: "DELETE" });
  revalidatePath("/cold-email/domains");
  return r;
}

// =====================================================================
// Sequences
// =====================================================================

export async function listColdSequences(params: { status?: string; cursor?: string; limit?: number } = {}) {
  const qs = new URLSearchParams();
  if (params.status) qs.set("status", params.status);
  if (params.cursor) qs.set("cursor", params.cursor);
  if (params.limit) qs.set("limit", String(params.limit));
  const q = qs.toString();
  return fetchWithAuth(`${SEQS}${q ? `?${q}` : ""}`);
}

export async function getColdSequence(id: string) {
  return fetchWithAuth(`${SEQS}/${id}`);
}

export async function createColdSequence(input: {
  name: string;
  personaFromName: string;
  personaReplyTo?: string | null;
  personaSignatureHtml?: string | null;
  sendingDays?: number[];
  sendingStartHour?: number;
  sendingEndHour?: number;
  defaultTimezone?: string;
  stopOnReply?: boolean;
  stopOnClick?: boolean;
  throttlePerHour?: number;
}) {
  const r = await fetchWithAuth(SEQS, {
    method: "POST",
    body: JSON.stringify(input),
  });
  revalidatePath("/cold-email");
  return r;
}

export async function patchColdSequence(id: string, patch: Record<string, unknown>) {
  const r = await fetchWithAuth(`${SEQS}/${id}`, {
    method: "PATCH",
    body: JSON.stringify(patch),
  });
  revalidatePath(`/cold-email/sequences/${id}`);
  return r;
}

export async function addColdStep(sequenceId: string, input: {
  waitDays?: number;
  subjectTemplate: string;
  bodyTemplate: string;
  textBodyTemplate?: string | null;
  useAiOpener?: boolean;
  threadWithPrev?: boolean;
}) {
  const r = await fetchWithAuth(`${SEQS}/${sequenceId}/steps`, {
    method: "POST",
    body: JSON.stringify(input),
  });
  revalidatePath(`/cold-email/sequences/${sequenceId}`);
  return r;
}

export async function patchColdStep(
  sequenceId: string,
  stepId: string,
  patch: Record<string, unknown>
) {
  const r = await explained(fetchWithAuth(`${SEQS}/${sequenceId}/steps/${stepId}`, {
    method: "PATCH",
    body: JSON.stringify(patch),
  }));
  revalidatePath(`/cold-email/sequences/${sequenceId}`);
  return r;
}

export async function deleteColdStep(sequenceId: string, stepId: string) {
  const r = await explained(fetchWithAuth(`${SEQS}/${sequenceId}/steps/${stepId}`, {
    method: "DELETE",
  }));
  revalidatePath(`/cold-email/sequences/${sequenceId}`);
  return r;
}

export async function addColdRecipients(
  sequenceId: string,
  emails: Array<{ email: string; vars?: Record<string, unknown> }>
) {
  const r = await fetchWithAuth(`${SEQS}/${sequenceId}/recipients`, {
    method: "POST",
    body: JSON.stringify({ emails }),
  });
  revalidatePath(`/cold-email/sequences/${sequenceId}`);
  return r;
}

export async function listColdRecipients(sequenceId: string, params: { cursor?: string; limit?: number } = {}) {
  const qs = new URLSearchParams();
  if (params.cursor) qs.set("cursor", params.cursor);
  if (params.limit) qs.set("limit", String(params.limit));
  const q = qs.toString();
  return fetchWithAuth(`${SEQS}/${sequenceId}/recipients${q ? `?${q}` : ""}`);
}

export async function listColdReplies(sequenceId: string, params: { cursor?: string; limit?: number } = {}) {
  const qs = new URLSearchParams();
  if (params.cursor) qs.set("cursor", params.cursor);
  if (params.limit) qs.set("limit", String(params.limit));
  const q = qs.toString();
  return fetchWithAuth(`${SEQS}/${sequenceId}/replies${q ? `?${q}` : ""}`);
}

export async function launchColdSequence(sequenceId: string, startAt?: string) {
  const r = await explained(fetchWithAuth(`${SEQS}/${sequenceId}/launch`, {
    method: "POST",
    body: JSON.stringify(startAt ? { startAt } : {}),
  }));
  if (r.explanation) return r;
  revalidatePath(`/cold-email/sequences/${sequenceId}`);
  return r;
}

export async function pauseColdSequence(sequenceId: string) {
  const r = await fetchWithAuth(`${SEQS}/${sequenceId}/pause`, { method: "POST" });
  revalidatePath(`/cold-email/sequences/${sequenceId}`);
  return r;
}

export async function resumeColdSequence(sequenceId: string) {
  const r = await explained(fetchWithAuth(`${SEQS}/${sequenceId}/resume`, { method: "POST" }));
  if (r.explanation) return r;
  revalidatePath(`/cold-email/sequences/${sequenceId}`);
  return r;
}

export async function lintColdEmailPreview(input: {
  subject: string;
  html: string;
  isFirstStep?: boolean;
}) {
  return fetchWithAuth(`${SEQS}/_lint-preview`, {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export async function verifyColdEmailsPreview(emails: string[]) {
  return fetchWithAuth(`${SEQS}/_verify-preview`, {
    method: "POST",
    body: JSON.stringify({ emails }),
  });
}

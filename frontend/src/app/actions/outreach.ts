"use server";

import { revalidatePath } from "next/cache";
import { fetchWithAuth } from "@/lib/api";
import { explained } from "@/lib/explained";

const BASE = "/outreach/sequences";

export async function listOutreachSequences() {
  return fetchWithAuth(BASE);
}

export async function getOutreachSequence(id: string) {
  return fetchWithAuth(`${BASE}/${id}`);
}

export async function createOutreachSequence(input: {
  name: string;
  personaFromName: string;
  personaReplyTo?: string | null;
  personaSignatureHtml?: string | null;
  sendingDays?: number[];
  sendingStartHour?: number;
  sendingEndHour?: number;
  defaultTimezone?: string;
  stopOnReply?: boolean;
  stopOnCallBooked?: boolean;
}) {
  const r = await fetchWithAuth(BASE, {
    method: "POST",
    body: JSON.stringify(input),
  });
  revalidatePath("/outreach");
  return r;
}

export async function addOutreachStep(
  sequenceId: string,
  input: {
    kind: "EMAIL" | "CALL" | "WAIT";
    waitDays?: number;
    subjectTemplate?: string;
    bodyTemplate?: string;
    textBodyTemplate?: string | null;
    useAiOpener?: boolean;
    threadWithPrev?: boolean;
    callPrompt?: string;
    callMaxDurationSec?: number;
  }
) {
  const r = await fetchWithAuth(`${BASE}/${sequenceId}/steps`, {
    method: "POST",
    body: JSON.stringify(input),
  });
  revalidatePath(`/outreach/${sequenceId}`);
  return r;
}

/** Everything but the kind, which stays. */
export async function patchOutreachStep(
  sequenceId: string,
  stepId: string,
  patch: Omit<Partial<Parameters<typeof addOutreachStep>[1]>, "kind"> & { textBodyTemplate?: null },
) {
  const r = await explained(fetchWithAuth(`${BASE}/${sequenceId}/steps/${stepId}`, {
    method: "PATCH",
    body: JSON.stringify(patch),
  }));
  revalidatePath(`/outreach/${sequenceId}`);
  return r;
}

export async function deleteOutreachStep(sequenceId: string, stepId: string) {
  const r = await fetchWithAuth(`${BASE}/${sequenceId}/steps/${stepId}`, {
    method: "DELETE",
  });
  revalidatePath(`/outreach/${sequenceId}`);
  return r;
}

export async function addOutreachRecipients(
  sequenceId: string,
  recipients: Array<{
    email?: string | null;
    phone?: string | null;
    contactId?: string | null;
    leadId?: string | null;
    vars?: Record<string, unknown>;
  }>
) {
  const r = await explained(fetchWithAuth(`${BASE}/${sequenceId}/recipients`, {
    method: "POST",
    body: JSON.stringify({ recipients }),
  }));
  if (r.explanation) return r;
  revalidatePath(`/outreach/${sequenceId}`);
  return r;
}

export async function launchOutreach(sequenceId: string, startAt?: string) {
  const r = await explained(fetchWithAuth(`${BASE}/${sequenceId}/launch`, {
    method: "POST",
    body: JSON.stringify(startAt ? { startAt } : {}),
  }));
  if (r.explanation) return r;
  revalidatePath(`/outreach/${sequenceId}`);
  return r;
}

export async function pauseOutreach(sequenceId: string) {
  const r = await fetchWithAuth(`${BASE}/${sequenceId}/pause`, { method: "POST" });
  revalidatePath(`/outreach/${sequenceId}`);
  return r;
}

export async function resumeOutreach(sequenceId: string) {
  const r = await explained(fetchWithAuth(`${BASE}/${sequenceId}/resume`, { method: "POST" }));
  if (r.explanation) return r;
  revalidatePath(`/outreach/${sequenceId}`);
  return r;
}

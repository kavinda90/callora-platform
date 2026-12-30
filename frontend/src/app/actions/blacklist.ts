"use server";

import { fetchWithAuth } from "@/lib/api";
import { explained } from "@/lib/explained";
import { revalidatePath } from "next/cache";

export async function addToBlacklist(phoneNumber: string, reason?: string) {
  const result = await explained(fetchWithAuth("/blacklist", {
    method: "POST",
    body: JSON.stringify({ phoneNumber, reason }),
  }));
  if (result.explanation) return result;
  revalidatePath("/blacklist");
  return result;
}

export async function removeFromBlacklist(id: string) {
  const result = await fetchWithAuth(`/blacklist/${id}`, { method: "DELETE" });
  revalidatePath("/blacklist");
  return result;
}

export interface AiOptOut {
  id: string;
  businessName: string;
  phone: string | null;
  markedAt: string | null;
  conversation: string;
  shortened: boolean;
  summary: string | null;
  keptBecause: string | null;
}

export async function listAiOptOuts(): Promise<{ items: AiOptOut[]; more: boolean }> {
  return fetchWithAuth("/call-config/ai-opt-outs");
}

export async function undoAiOptOut(leadId: string): Promise<{ explanation?: string }> {
  const result = await explained(fetchWithAuth(`/call-config/ai-opt-outs/${encodeURIComponent(leadId)}/undo`, { method: "POST" }));
  revalidatePath("/blacklist");
  return result;
}

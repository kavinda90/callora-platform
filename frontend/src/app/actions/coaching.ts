"use server";

import { revalidatePath } from "next/cache";
import { fetchWithAuth } from "@/lib/api";
import { explained } from "@/lib/explained";

const BASE = "/coaching";

export async function listCoachingDigests() {
  return fetchWithAuth(`${BASE}/digests`);
}

export async function getCoachingDigest(id: string) {
  return fetchWithAuth(`${BASE}/digests/${id}`);
}

export async function generateCoachingDigest(input?: { userId?: string | null; weekStartUtc?: string }) {
  const r = await explained(fetchWithAuth(`${BASE}/generate`, {
    method: "POST",
    body: JSON.stringify(input ?? {}),
  }));
  if (r.explanation) return r;
  revalidatePath("/coaching");
  return r;
}

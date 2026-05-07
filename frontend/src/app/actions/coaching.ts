"use server";

import { revalidatePath } from "next/cache";
import { fetchWithAuth } from "@/lib/api";

const BASE = "/coaching";

export async function listCoachingDigests() {
  return fetchWithAuth(`${BASE}/digests`);
}

export async function getCoachingDigest(id: string) {
  return fetchWithAuth(`${BASE}/digests/${id}`);
}

export async function generateCoachingDigest(input?: { userId?: string | null; weekStartUtc?: string }) {
  const r = await fetchWithAuth(`${BASE}/generate`, {
    method: "POST",
    body: JSON.stringify(input ?? {}),
  });
  revalidatePath("/coaching");
  return r;
}

"use server";

import { revalidatePath } from "next/cache";
import { fetchWithAuth } from "@/lib/api";

const BASE = "/onboarding";

export async function getChecklist() {
  return fetchWithAuth(`${BASE}/checklist`);
}

export async function setSandboxMode(enabled: boolean) {
  const r = await fetchWithAuth(`${BASE}/sandbox`, {
    method: "POST",
    body: JSON.stringify({ enabled }),
  });
  revalidatePath("/dashboard");
  revalidatePath("/settings");
  return r;
}

export async function listTemplates() {
  return fetchWithAuth(`${BASE}/templates`);
}

export async function cloneTemplate(slug: string) {
  const r = await fetchWithAuth(`${BASE}/templates/${slug}/clone`, { method: "POST" });
  revalidatePath("/campaigns");
  revalidatePath("/dashboard");
  return r;
}

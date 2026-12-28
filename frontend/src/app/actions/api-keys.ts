"use server";

import { ApiError, fetchWithAuth } from "@/lib/api";
import { revalidatePath } from "next/cache";
import { unstable_rethrow } from "next/navigation";

export interface PublicApiKey {
  id: string;
  name: string;
  prefix: string;
  scopes: string[];
  lastUsedAt: string | null;
  createdAt: string;
  revokedAt: string | null;
  maskedKey: string;
}

export async function listPublicApiKeys(): Promise<PublicApiKey[]> {
  return fetchWithAuth("/developer/keys");
}

/** An error thrown by an action reaches the browser without its text, so it is returned. */
function refused(err: unknown, otherwise: string): { error: string } {
  unstable_rethrow(err);
  if (err instanceof ApiError && err.status === 403) return { error: "Only an admin of your organisation can do this." };
  return { error: (err instanceof ApiError && err.explanation) || otherwise };
}

export async function createPublicApiKey(input: {
  name: string;
  scopes: string[];
}): Promise<{ created: PublicApiKey & { key: string } } | { error: string }> {
  try {
    const row = await fetchWithAuth("/developer/keys", { method: "POST", body: JSON.stringify(input) });
    revalidatePath("/settings/developers/api-keys");
    return { created: { ...row, maskedKey: `${row.prefix}…`, lastUsedAt: null, revokedAt: null } };
  } catch (err) {
    return refused(err, "The key couldn't be created. Please try again.");
  }
}

export async function revokePublicApiKey(id: string): Promise<{ error?: string }> {
  try {
    await fetchWithAuth(`/developer/keys/${encodeURIComponent(id)}`, { method: "DELETE" });
    revalidatePath("/settings/developers/api-keys");
    return {};
  } catch (err) {
    return refused(err, "The key couldn't be revoked, so it may still work. Please try again.");
  }
}

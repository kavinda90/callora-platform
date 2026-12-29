"use server";

import { ApiError, fetchWithAuth } from "@/lib/api";
import { revalidatePath } from "next/cache";
import { unstable_rethrow } from "next/navigation";

export interface TeamMember {
  id: string;
  name: string | null;
  email: string;
  role: string;
  createdAt: string;
}

export async function listTeam(): Promise<TeamMember[]> {
  return fetchWithAuth("/settings/team");
}

/** An error thrown by an action reaches the browser without its text, so it is returned. */
function refused(err: unknown, otherwise: string): { error: string } {
  unstable_rethrow(err);
  if (!(err instanceof ApiError)) return { error: otherwise };
  if (err.explanation) return { error: err.explanation };
  if (err.status === 403) return { error: "Only an admin can do this." };
  if (err.status === 404) return { error: "This person is no longer on your team. Reload the page to see the current list." };
  return { error: otherwise };
}

export async function changeTeamRole(userId: string, role: string): Promise<{ error?: string }> {
  try {
    await fetchWithAuth(`/settings/team/${encodeURIComponent(userId)}/role`, { method: "PATCH", body: JSON.stringify({ role }) });
    revalidatePath("/settings/team");
    return {};
  } catch (err) {
    return refused(err, "The role couldn't be changed. Please try again.");
  }
}

export async function removeTeamMember(userId: string): Promise<{ error?: string }> {
  try {
    await fetchWithAuth(`/settings/team/${encodeURIComponent(userId)}`, { method: "DELETE" });
    revalidatePath("/settings/team");
    return {};
  } catch (err) {
    return refused(err, "This person couldn't be removed, so they may still have access. Please try again.");
  }
}

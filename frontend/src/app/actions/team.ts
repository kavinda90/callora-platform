"use server";

import { ApiError, fetchWithAuth } from "@/lib/api";
import { clientIpHeader } from "@/lib/clientIp";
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

export interface Invitation {
  id: string;
  email: string;
  role: string;
  expiresAt: string;
  expired: boolean;
}
export interface Invitations {
  invitations: Invitation[];
  members: number;
  limit: number;
}
/** `maybe_sent`: we don't know whether the email went out. */
type EmailOutcome = "sent" | "maybe_sent" | "not_sent";

/** Null if they can't be loaded, or the account is on hold. */
export async function listInvitations(): Promise<Invitations | null> {
  try {
    return await fetchWithAuth("/auth/invitations");
  } catch (err) {
    unstable_rethrow(err);
    return null;
  }
}

async function sendInvitation(path: string, body?: object): Promise<{ email: EmailOutcome } | { error: string }> {
  try {
    const answer = await fetchWithAuth(path, { method: "POST", body: JSON.stringify(body ?? {}), timeoutMs: 20_000 });
    return { email: answer.email };
  } catch (err) {
    return refused(err, "The invitation couldn't be sent. Reload the page to see whether it was saved.");
  } finally {
    revalidatePath("/settings/team");
  }
}

export async function inviteToTeam(email: string, role: string) {
  return sendInvitation("/auth/invitations", { email, role });
}

export async function resendInvitation(id: string) {
  return sendInvitation(`/auth/invitations/${encodeURIComponent(id)}/resend`);
}

export async function withdrawInvitation(id: string): Promise<{ error?: string }> {
  try {
    await fetchWithAuth(`/auth/invitations/${encodeURIComponent(id)}`, { method: "DELETE" });
    revalidatePath("/settings/team");
    return {};
  } catch (err) {
    return refused(err, "The invitation couldn't be withdrawn, so its link may still work. Please try again.");
  }
}

// For someone who isn't signed in: the link is the proof.
async function withLink<T>(what: string, body: object): Promise<{ data: T } | { error: string }> {
  try {
    const data = await fetchWithAuth(`/auth/invitations/${what}`, {
      method: "POST",
      headers: await clientIpHeader(),
      body: JSON.stringify(body),
    });
    return { data };
  } catch (err) {
    if (err instanceof ApiError && err.status === 429) {
      return { error: "Too many attempts from your network. Try again in 15 minutes." };
    }
    return refused(err, "Something went wrong. Please try again.");
  }
}

export async function previewInvitation(token: string) {
  return withLink<{ email: string; role: string; organizationName: string }>("preview", { token });
}

export async function acceptInvitation(token: string, name: string, password: string) {
  return withLink<{ success: true }>("accept", { token, name, password });
}

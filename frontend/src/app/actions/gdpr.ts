"use server";

import { unstable_rethrow } from "next/navigation";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { endSessionIfDead } from "@/lib/deadSession";

const API_URL = process.env.API_URL || "http://backend:4000/api";

/**
 * Server actions for the data page (/settings/data).
 *
 * Export returns the JSON bundle and the client turns it into a download.
 * Delete can be repeated: a deletion that stopped halfway is finished by
 * calling it again (CAL-070).
 *
 * Errors are turned into our own plain text here. The API's `error` field is a
 * code, and is never shown.
 */

export type DeletionState =
  /** Deletion can be requested (or nothing says it can't). */
  | { kind: "open"; name: string }
  /** Requested, not finished. Only an admin gets this answer. */
  | { kind: "unfinished"; name: string }
  /** The organisation is closed to this user: no dashboard. */
  | { kind: "closed" }
  /** Payment is overdue or the account is suspended: not available here. */
  | { kind: "blocked" }
  | { kind: "not-admin" }
  | { kind: "unavailable" };

export interface DeleteResult {
  success: boolean;
  error?: string;
  /** The session is over, so there is nothing to retry. */
  signedOut?: boolean;
  /** Calling and sending are stopped but the data is not erased. */
  unfinished?: boolean;
}

async function sessionToken(): Promise<string | undefined> {
  const session = await getServerSession(authOptions);
  return session?.user?.accessToken;
}

type Body = Record<string, unknown>;

function parseBody(text: string): Body {
  try {
    const data: unknown = JSON.parse(text);
    return typeof data === "object" && data !== null ? (data as Body) : {};
  } catch {
    return {};
  }
}

async function getJson(path: string, token: string) {
  const res = await fetch(`${API_URL}${path}`, {
    headers: { Authorization: `Bearer ${token}` },
    cache: "no-store",
    signal: AbortSignal.timeout(15_000),
  });
  await endSessionIfDead(res);
  return { status: res.status, body: parseBody(await res.text()) };
}

async function readDeletionState(token: string): Promise<DeletionState> {
  try {
    const { status, body } = await getJson("/privacy/status", token);
    if (status === 200 && typeof body.name === "string") {
      return {
        kind: body.deletionRequestedAt ? "unfinished" : "open",
        name: body.name,
      };
    }
    if (status === 402) {
      return { kind: body.status === "CANCELED" ? "closed" : "blocked" };
    }
    if (status === 403) {
      // The role check says nothing about the organisation. Settings does.
      const settings = await getJson("/settings", token);
      const closed = settings.status === 402 && settings.body.status === "CANCELED";
      return { kind: closed ? "closed" : "not-admin" };
    }
    return { kind: "unavailable" };
  } catch (err) {
    unstable_rethrow(err);
    return { kind: "unavailable" };
  }
}

export async function getDeletionState(): Promise<DeletionState> {
  const token = await sessionToken();
  if (!token) return { kind: "unavailable" };
  return readDeletionState(token);
}

export async function exportMyData(): Promise<{
  success: boolean;
  bundle?: unknown;
  error?: string;
}> {
  const failed = "We couldn't prepare the export. Please try again.";
  const token = await sessionToken();
  if (!token) return { success: false, error: "Please sign in again." };
  try {
    const res = await fetch(`${API_URL}/privacy/export`, {
      method: "GET",
      headers: { Authorization: `Bearer ${token}` },
      cache: "no-store",
    });
    await endSessionIfDead(res);
    const text = await res.text();
    if (!res.ok) return { success: false, error: failed };
    return { success: true, bundle: JSON.parse(text) };
  } catch (err) {
    unstable_rethrow(err);
    return { success: false, error: failed };
  }
}

function deleteErrorText(status: number, body: Body): string {
  // Only the deletion route's own 500 and 502 carry text written for the admin.
  if ((status === 500 || status === 502) && typeof body.message === "string") {
    return body.message;
  }
  if (status === 402) {
    return "Deletion isn't available while a payment is overdue or the account is suspended or cancelled. Email hello@callora.ai.";
  }
  if (status === 403) return "Only an admin can delete the organisation.";
  if (status === 429) return "Too many requests. Wait a minute, then try again.";
  return "Deletion did not finish. Please try again.";
}

export async function deleteMyOrganization(input: {
  typedOrgName: string;
  reason?: string;
}): Promise<DeleteResult> {
  const token = await sessionToken();
  if (!token) return { success: false, signedOut: true };

  // The name is checked against the API's, not one the browser sends.
  const state = await readDeletionState(token);
  if (state.kind !== "open" && state.kind !== "unfinished") {
    return {
      success: false,
      error: "We couldn't check your organisation, so nothing was sent. Reload the page and try again.",
    };
  }
  if (input.typedOrgName.trim() !== state.name.trim()) {
    return { success: false, error: "The organisation name does not match." };
  }

  let error: string;
  try {
    const res = await fetch(`${API_URL}/privacy/delete`, {
      method: "DELETE",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        confirmation: "DELETE_MY_ORG",
        reason: input.reason?.trim() || undefined,
      }),
      cache: "no-store",
    });
    await endSessionIfDead(res);
    const text = await res.text();
    if (res.ok) return { success: true };
    if (res.status === 401) return { success: false, signedOut: true };
    error = deleteErrorText(res.status, parseBody(text));
  } catch (err) {
    unstable_rethrow(err);
    error = "We didn't get an answer, so the deletion may or may not have finished. Reload this page to check.";
  }
  const after = await readDeletionState(token);
  return { success: false, error, unfinished: after.kind === "unfinished" };
}

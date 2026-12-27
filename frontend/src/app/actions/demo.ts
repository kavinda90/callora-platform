"use server";

import { ApiError, fetchWithAuth } from "@/lib/api";
import { explained } from "@/lib/explained";

export interface DemoCallInput {
  /** A UUID chosen by the page. The same id sent again starts no second call. */
  id: string;
  phone: string;
  name: string;
  description?: string;
  firstMessage?: string;
}

export interface DemoCallAnalysis {
  sentiment: "POSITIVE" | "NEGATIVE" | "NEUTRAL";
  interestScore: number;
  summary: string;
  nextSteps: string;
  isQualified: boolean;
}

export interface DemoCallResult {
  status: "COMPLETED" | "NO_ANSWER" | "VOICEMAIL" | "FAILED";
  durationSeconds: number;
  transcript?: string;
  cost?: number;
  analysis: DemoCallAnalysis;
}

export interface DemoCallLog {
  id: string;
  createdAt: string;
  status: string;
  duration: number;
  summary?: string;
  cost?: number;
  lead: { businessName: string; phone: string };
}

/** The call's id, or why the API refused it. Throws if the request failed. */
export type DemoCallStart = { id: string; alreadyRunning?: boolean } | { explanation: string };

export type DemoCallState =
  | { state: "DONE"; result: DemoCallResult; analyzing: boolean }
  | { state: "IN_PROGRESS" | "UNKNOWN" | "NOT_CALLED"; explanation?: string };

export async function startDemoCall(data: DemoCallInput): Promise<DemoCallStart> {
  return explained(fetchWithAuth("/demo/call", {
    method: "POST",
    body: JSON.stringify(data),
  }));
}

/** The call's state, or why the API refused to tell it. Throws if the request failed. */
export async function getDemoCall(id: string): Promise<DemoCallState | { explanation: string }> {
  const answer = fetchWithAuth(`/demo/call/${encodeURIComponent(id)}`);
  // "Too many requests" says nothing about the call: the page has to ask again.
  await answer.catch((err: unknown) => {
    if (err instanceof ApiError && err.status === 429) throw err;
  });
  return explained(answer);
}

export async function getDemoHistory(): Promise<DemoCallLog[]> {
  return fetchWithAuth("/demo/history");
}

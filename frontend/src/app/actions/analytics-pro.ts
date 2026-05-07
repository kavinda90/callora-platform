"use server";

import { fetchWithAuth } from "@/lib/api";

const BASE = "/analytics-pro";

export async function listCostRollup() {
  return fetchWithAuth(`${BASE}/cost`);
}
export async function listCostDaily() {
  return fetchWithAuth(`${BASE}/cost/daily`);
}
export async function listScorecards(flagged = false) {
  return fetchWithAuth(`${BASE}/scorecards${flagged ? "?flagged=1" : ""}`);
}
export async function getScorecard(id: string) {
  return fetchWithAuth(`${BASE}/scorecards/${id}`);
}
export async function listCohortFunnel(weekStart?: string) {
  const qs = weekStart ? `?weekStart=${encodeURIComponent(weekStart)}` : "";
  return fetchWithAuth(`${BASE}/funnel${qs}`);
}

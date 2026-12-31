"use server";

import { cache } from "react";
import { unstable_rethrow } from "next/navigation";
import { tenantGet } from "@/lib/tenantApi";

export interface PlanUsage {
  items: { key: string; used: number; limit: number | null }[];
  aiPercent: number | null;
  stopped: "plan_limit" | "spend_cap_day" | "spend_cap" | "trial" | null;
  trial: boolean;
}

/** Once per page: the banner and the billing page both ask. */
const read = cache(async (): Promise<PlanUsage | null> => {
  try {
    const usage = (await tenantGet("/billing/usage"))?.usage as PlanUsage | null | undefined;
    return Array.isArray(usage?.items) ? usage : null;
  } catch (err) {
    unstable_rethrow(err);
    return null;
  }
});

export async function getPlanUsage(): Promise<PlanUsage | null> {
  return read();
}

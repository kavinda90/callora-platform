"use server";

import { unstable_rethrow } from "next/navigation";
import { tenantGet } from "@/lib/tenantApi";

export interface SpendCap {
  dailyCapCents: number;
  currentDayCents: number;
  monthlyCapCents: number;
  currentMonthCents: number;
  /** A trial has limits of its own, for its whole life. */
  trial: boolean;
}

/**
 * Returns the org's current spend cap state for today and this month.
 * Used by Settings → Usage & Spend Cap to render progress bars.
 */
export async function getSpendCap(): Promise<SpendCap | null> {
  try {
    const data = await tenantGet("/billing/spend-cap");
    return (
      data && {
        dailyCapCents: Number(data.dailyCapCents ?? 0),
        currentDayCents: Number(data.currentDayCents ?? 0),
        monthlyCapCents: Number(data.monthlyCapCents ?? 0),
        currentMonthCents: Number(data.currentMonthCents ?? 0),
        trial: data.trial === true,
      }
    );
  } catch (err) {
    unstable_rethrow(err);
    return null;
  }
}

"use server";

import { unstable_rethrow } from "next/navigation";
import { tenantGet } from "@/lib/tenantApi";

export interface AssignedNumber {
  /** Null while the customer has no number of their own and calls use a shared one. */
  e164: string | null;
}

/** The customer's own outbound number. Null when it can't be read now. */
export async function getAssignedNumber(): Promise<AssignedNumber | null> {
  try {
    const data = await tenantGet("/call-config/number");
    return data && { e164: typeof data.e164 === "string" ? data.e164 : null };
  } catch (err) {
    unstable_rethrow(err);
    return null;
  }
}

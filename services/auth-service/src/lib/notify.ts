import { internalHeaders } from "@callora/shared";

const NOTIFICATION_SERVICE_URL = process.env.NOTIFICATION_SERVICE_URL ?? "http://localhost:4008";

/** `maybe_sent`: no clear answer, so don't send it again without a look (CAL-163). */
export type EmailOutcome = "sent" | "maybe_sent" | "not_sent";

interface SendOptions {
  /** Counts for this organisation, and is refused rather than skipped. */
  organizationId?: string;
  timeoutMs?: number;
}

/** Never throws. */
export async function sendNotificationEmail(
  template: string,
  to: string,
  data: Record<string, unknown>,
  { organizationId, timeoutMs }: SendOptions = {},
): Promise<EmailOutcome> {
  try {
    const res = await fetch(`${NOTIFICATION_SERVICE_URL}/internal/send-email`, {
      method: "POST",
      headers: internalHeaders(),
      body: JSON.stringify({ template, to, data, ...(organizationId && { organizationId, required: true }) }),
      ...(timeoutMs && { signal: AbortSignal.timeout(timeoutMs) }),
    });
    if (res.ok) return "sent";
    console.error(`[email] ${template} not sent: notification-service answered ${res.status}`);
    return res.status === 502 ? "maybe_sent" : "not_sent";
  } catch (err) {
    console.error(`[email] Failed to call notification-service for ${template}:`, (err as Error)?.name);
    const code = (err as { cause?: { code?: unknown } } | null)?.cause?.code;
    return code === "ECONNREFUSED" || code === "ENOTFOUND" ? "not_sent" : "maybe_sent";
  }
}

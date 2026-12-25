// Per-service secret manifest for notification-service.
// Only secrets in ALLOWED_SECRETS may be requested via getServiceSecret().

import { getSecret, getSecretSync } from "@callora/shared";

export const SERVICE_NAME = "notification-service";

export const ALLOWED_SECRETS = [
  "SMTP_HOST",
  "SMTP_PORT",
  "SMTP_USER",
  "SMTP_PASS",
  "SMTP_FROM",
  "RESEND_WEBHOOK_SECRET",
  // Cold email — Wave A. Resend HTTP API key powers domain provisioning +
  // sequence sends. Admin token gates the platform pool ops endpoints.
  "RESEND_API_KEY",
  "COLD_EMAIL_ADMIN_TOKEN",
  // Wave C — Gemini powers the per-recipient AI opener + reply
  // classification. The lead-service also reads this; both services share
  // the same key from the platform secrets backend.
  "GEMINI_API_KEY",
  // Resend inbound parse signature (separate from outbound webhook secret).
  "RESEND_INBOUND_SECRET",
  // Wave D — Google Postmaster Tools service-account JSON (single string).
  // Optional. When unset the reputation pull is a no-op and we fall back to
  // webhook-driven scoring only.
  "GOOGLE_POSTMASTER_SERVICE_ACCOUNT",
  // Wave E — Microsoft SNDS access key (per IP). Optional; when unset, the
  // SNDS roll-up is a no-op.
  "MICROSOFT_SNDS_KEY",
] as const;

export type AllowedSecret = (typeof ALLOWED_SECRETS)[number];

function assertAllowed(name: string): asserts name is AllowedSecret {
  if (!(ALLOWED_SECRETS as readonly string[]).includes(name)) {
    throw new Error(
      `[${SERVICE_NAME}] secret "${name}" is not in the allow-list. Add it to ALLOWED_SECRETS in services/${SERVICE_NAME}/src/config.ts if it is genuinely required.`,
    );
  }
}

export async function getServiceSecret(name: AllowedSecret): Promise<string> {
  assertAllowed(name);
  return getSecret(name, SERVICE_NAME);
}

export function getServiceSecretSync(name: AllowedSecret): string {
  assertAllowed(name);
  return getSecretSync(name, SERVICE_NAME);
}

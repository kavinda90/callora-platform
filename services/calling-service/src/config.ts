// Per-service secret manifest for calling-service.
// Only secrets in ALLOWED_SECRETS may be requested via getServiceSecret().

import { getSecret, getSecretSync } from "@callora/shared";

export const SERVICE_NAME = "calling-service";

export const ALLOWED_SECRETS = [
  "VAPI_PRIVATE_KEY",
  "VAPI_PHONE_NUMBER_ID",
  // CAL-228 — the account that numbers for calling are bought in.
  "TWILIO_ACCOUNT_SID",
  "TWILIO_API_KEY",
  "TWILIO_API_SECRET",
  // Wave F3 — calendar provider OAuth client credentials.
  "GOOGLE_CALENDAR_CLIENT_ID",
  "GOOGLE_CALENDAR_CLIENT_SECRET",
  "MICROSOFT_OAUTH_CLIENT_ID",
  "MICROSOFT_OAUTH_CLIENT_SECRET",
  // Wave F4 — transcript embeddings via Gemini text-embedding-004.
  "GEMINI_API_KEY",
  // Wave F6 — number reputation feed credentials (optional; falls back
  // to webhook-driven scoring + answer-rate decay when unset).
  "HIYA_API_KEY",
  "FREECALLERREGISTRY_API_KEY",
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

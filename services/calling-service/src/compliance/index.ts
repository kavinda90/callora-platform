// Public compliance API for calling-service.
//
// Every outbound call funnels through `complianceCheck`; opt-outs are checked
// next to it, by `findOptOut` in ./optOut.ts. Decisions are
// default-deny on uncertainty (DB error, missing org, invalid format).
// Logs use a redacted phone (last 4 digits) to avoid leaking PII into
// log aggregators.

import { callCountry } from "@callora/shared";

import { classifyNumber } from "./numberPolicy.js";
import { injectConsentDisclosure } from "./consent.js";
import { recordingRetentionDays } from "./retention.js";

export interface ComplianceResult {
  allowed: boolean;
  reason?: string;
  // `code` retained for backwards-compat with the prior stub shape.
  code?: string;
}

export const COUNTRY_NOT_CALLED = "country_not_called";

function redactPhone(phoneE164: string): string {
  if (!phoneE164 || phoneE164.length < 4) return "****";
  return `***${phoneE164.slice(-4)}`;
}

function log(level: "info" | "warn", msg: string, meta: Record<string, unknown>) {
  const line = JSON.stringify({
    level,
    service: "calling-service",
    component: "compliance",
    msg,
    ...meta,
  });
  if (level === "warn") {
    console.warn(line);
  } else {
    console.log(line);
  }
}

/**
 * complianceCheck — single entry point for outbound-call gating.
 *
 * Returns `{ allowed: false, reason }` if the call must not proceed.
 * Reasons are short machine-readable codes that callers can persist on
 * the CallLog or surface in the UI.
 */
export async function complianceCheck(
  phoneE164: string,
  orgId: string
): Promise<ComplianceResult> {
  const phoneTag = redactPhone(phoneE164);

  // 1. Format validation
  const classification = classifyNumber(phoneE164);
  if (classification.kind === "invalid") {
    log("warn", "blocked_invalid_format", { phoneTag, orgId });
    return { allowed: false, reason: "invalid_phone_format" };
  }

  // 2. Premium-rate is never allowed
  if (classification.kind === "premium") {
    log("warn", "blocked_premium", {
      phoneTag,
      orgId,
      countryCode: classification.countryCode,
    });
    return { allowed: false, reason: "premium_rate_blocked" };
  }

  // 3. Only countries whose calling hours are known (CAL-173)
  if (!callCountry(phoneE164)) {
    log("warn", "blocked_country", { phoneTag, orgId, countryCode: classification.countryCode });
    return { allowed: false, reason: COUNTRY_NOT_CALLED };
  }

  log("info", "allowed", {
    phoneTag,
    orgId,
    kind: classification.kind,
    countryCode: classification.countryCode,
  });
  return { allowed: true };
}

export { injectConsentDisclosure, recordingRetentionDays };
export { classifyNumber } from "./numberPolicy.js";
export { checkFtcDnc } from "./ftcFallback.js";

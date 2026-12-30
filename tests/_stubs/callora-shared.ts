// Vitest stub for @callora/shared. Tests that need real shape should use
// vi.mock() with a fuller factory; this only avoids the "no generated
// prisma client" load error during module evaluation.

export const prisma: any = new Proxy(
  {},
  {
    get() {
      return new Proxy(
        {},
        {
          get: () =>
            (..._args: any[]) =>
              Promise.resolve(null),
        }
      );
    },
  }
);

export const meterAndCharge = async (..._args: any[]) => undefined;
export const isOrgClosed = async (..._args: any[]) => false;
export const isOrgBlocked = async (..._args: any[]) => false;
export const findBlockedOrgs = async (..._args: any[]) => new Set<string>();
export const recordUsage = async (..._args: any[]) => undefined;
export const assertWithinQuota = async (..._args: any[]) => ({ leadsLeft: null });
export const takeTrialLead = async (..._args: any[]) => true;
// CAL-076: the REAL trial limits; the module imports only types.
export { NEVER_PAID, TRIAL_LIMITS, neverPaid, onTrialMoney, trialEnded, trialUsage } from "../../shared/src/quota/trial";
export { PLAN_CALL_MINUTES, callMinutesUsed } from "../../shared/src/quota/minutes";
// CAL-276: the REAL one; the module imports nothing.
export { customerAudit } from "../../shared/src/customerAudit";
export const getSecret = async (name: string) => process.env[name] ?? "";
// CAL-083: the REAL encryption of connected accounts' keys.
export { assertCanSeal, isSealedToken, sealToken, openToken, TOKEN_UNREADABLE } from "../../shared/src/secrets/tokens";
export const getSecretSync = (name: string) => process.env[name] ?? "";
export const clearSecretsCache = () => undefined;
export const _resetBackendForTesting = () => undefined;
export const SECRET_TTL_MS = 60_000;
export class SecretNotFoundError extends Error {}
export class QuotaExceededError extends Error {
  name = "QuotaExceededError";
}
// CAL-174: the Gemini check, allowing everything.
export const reserveSpend = async (..._args: any[]): Promise<Date | null> => null;
export const releaseSpend = async (..._args: any[]) => undefined;
export const assertPlanLimitLeft = async (..._args: any[]) => undefined;
export const reserveGemini = async (..._args: any[]) => ({
  next: async () => undefined,
  record: async (_tokens: number) => undefined,
});
export const geminiTokens = (..._args: any[]) => 1;
export const refusalAnswer = (_err: unknown) => null;
export class SpendCapRefusedError extends Error {
  name = "SpendCapRefusedError";
}
export class SpendCapCheckError extends Error {
  name = "SpendCapCheckError";
}
export const buildHealthBody = () => ({ status: "ok" });
export const makeHealthHandler = () => (_req: any, res: any) => res.json({ status: "ok" });
export const logger = {
  info: (..._a: any[]) => undefined,
  warn: (..._a: any[]) => undefined,
  error: (..._a: any[]) => undefined,
  debug: (..._a: any[]) => undefined,
  child: () => logger,
};
export const timeVendorCall = async (...args: any[]) => {
  const fn = args[args.length - 1];
  return typeof fn === "function" ? fn() : undefined;
};
export const setCircuitBreakerState = (..._args: any[]) => undefined;
export const incVendorFailure = (..._args: any[]) => undefined;
export const incVendorSuccess = (..._args: any[]) => undefined;
export const httpRequestDuration = { observe: () => undefined };
export class EnvSecretBackend {}
export class AwsSecretsManagerBackend {}
export default prisma;

// CAL-061: the REAL tenant session check, never a fake that accepts.
export { checkTenantSession } from "../../shared/src/auth/index";
export { LoginGuard } from "../../shared/src/auth/loginGuard";

// CAL-081: the REAL shutdown signals; they take no signal handler under test.
export { stopping, giveUp, trackWorker, trackServer } from "../../shared/src/shutdown";

// CAL-067: the REAL crash guard, wiring and metrics registry, never fakes.
export {
  guardApp,
  installProcessHandlers,
  reportError,
  serverError,
  watchWorker,
  closeWithUpstream,
  plainProxyError,
  wireObservabilityFront,
} from "../../shared/src/observability/wire";
export { describeError } from "../../shared/src/observability/crashGuard";
export { describeVendorError, vendorFailure, WRONG_KEY } from "../../shared/src/observability/vendorError";
export { registry, errorsCounter, PROM_CONTENT_TYPE } from "../../shared/src/observability/metrics";
export { requestIdMiddleware } from "../../shared/src/observability/requestId";
export { httpMetricsMiddleware } from "../../shared/src/observability/httpMetrics";

// CAL-097: the REAL phone parser and Blacklist comparison, never fakes.
export { parsePhone, phoneKey, phonesToBlock, optOutDigits, withTrunkZero, oldPhoneForms, PHONE_PROBLEMS, PHONE_NOT_CALLABLE } from "../../shared/src/phone";
export { findBlacklisted, isBlacklisted } from "../../shared/src/blacklist";

// CAL-081/CAL-169: the REAL claims and charge, never fakes. Loaded on first use:
// they need the Prisma client, which a test has to mock first.
const claims = () => import("../../shared/src/claims/index");
export const claimStep = async (...args: any[]) => ((await claims()).claimStep as any)(...args);
export const markAccepted = async (...args: any[]) => ((await claims()).markAccepted as any)(...args);
export const markUnknown = async (...args: any[]) => ((await claims()).markUnknown as any)(...args);
export const releaseStep = async (...args: any[]) => ((await claims()).releaseStep as any)(...args);
export const expireClaims = async (...args: any[]) => ((await claims()).expireClaims as any)(...args);
export const chargeInTx = async (...args: any[]) =>
  ((await import("../../shared/src/quota/index")).chargeInTx as any)(...args);
export { startConnection, finishConnection, CONNECT_COOKIES } from "../../shared/src/oauthConnect";
export { internalHeaders, requireInternalToken } from "../../shared/src/internal";
export { pageLimit, pageQuery, readPage } from "../../shared/src/page";
export { requireSigningSecrets, warnWeakPepper } from "../../shared/src/signingSecrets";
export {
  buildStateDefaults,
  callStates,
  getStaticWindow,
  inferStateFromAreaCode,
  isWithinAllowedWindow,
  nextAllowedWindow,
  stateTimezone,
} from "../../shared/src/callWindow";
export { callCountry } from "../../shared/src/callCountries";
// CAL-238: the REAL check of addresses that others supply, never a fake that lets all through.
export {
  checkedUrl,
  destinationChecks,
  guardedLookup,
  isPublicAddress,
  requestErrorCode,
  DestinationNotAllowedError,
  PublicRequestError,
} from "../../shared/src/publicDestination";
export { CUSTOMER_CALL_FIELDS, CALL_COST_FIELDS, OUTREACH_NOTE, customerCall } from "../../shared/src/calls";

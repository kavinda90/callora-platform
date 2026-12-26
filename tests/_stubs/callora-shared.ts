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
export const assertWithinQuota = async (..._args: any[]) => undefined;
export const getSecret = async (name: string) => process.env[name] ?? "";
export const getSecretSync = (name: string) => process.env[name] ?? "";
export const clearSecretsCache = () => undefined;
export const _resetBackendForTesting = () => undefined;
export const SECRET_TTL_MS = 60_000;
export class SecretNotFoundError extends Error {}
export class QuotaExceededError extends Error {
  name = "QuotaExceededError";
}
// CAL-174: the Gemini check, allowing everything.
export const reserveSpend = async (..._args: any[]) => undefined;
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
export const startOtel = () => undefined;
export const activeTraceId = () => undefined;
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

// CAL-081: the REAL shutdown signals; they take no signal handler under test.
export { stopping, giveUp, trackWorker, trackServer } from "../../shared/src/shutdown";

// CAL-067: the REAL crash guard, wiring and metrics registry, never fakes.
export {
  guardApp,
  installProcessHandlers,
  reportError,
  watchWorker,
  closeWithUpstream,
  wireObservabilityFront,
} from "../../shared/src/observability/wire";
export { describeError } from "../../shared/src/observability/crashGuard";
export { registry, errorsCounter, PROM_CONTENT_TYPE } from "../../shared/src/observability/metrics";
export { requestIdMiddleware } from "../../shared/src/observability/requestId";
export { httpMetricsMiddleware } from "../../shared/src/observability/httpMetrics";

// Public secrets API.
//
// Usage:
//   import { getSecret, getSecretSync } from "@callora/shared";
//   const stripeKey = await getSecret("STRIPE_SECRET_KEY", "billing-service");
//
// The second argument names the calling service in KeyAccessLog.
//
// Per-service allow-lists live in services/<name>/src/config.ts and call
// getSecret() under the hood. Direct callers of getSecret() bypass the
// allow-list and should generally be avoided outside boot code.

import {
  EnvSecretBackend,
  SecretBackend,
  SecretDecryptError,
  SecretNotFoundError,
} from "./backend.js";
import { AwsSecretsManagerBackend } from "./aws.js";
import { DbSecretBackend } from "./db.js";
import {
  clearCache as clearSecretCache,
  clearInflight,
  getCached,
  getInflight,
  setCached,
  setInflight,
  SECRET_TTL_MS,
} from "./cache.js";
import {
  _resetKeyAccessRecorderForTesting,
  recordKeyAccess,
  KeyAccessErrorCode,
  SecretConsumer,
} from "./audit.js";

export type SecretBackendName = "env" | "aws" | "db";

function selectBackend(): SecretBackend {
  const choice = (process.env.SECRETS_BACKEND ?? "db").toLowerCase();
  switch (choice) {
    case "aws": {
      const region = process.env.AWS_REGION ?? "us-east-1";
      const prefix = process.env.AWS_SECRETS_PREFIX;
      return new AwsSecretsManagerBackend({ region, prefix });
    }
    case "db":
      return new DbSecretBackend();
    case "env":
    default:
      return new EnvSecretBackend();
  }
}

// Initialised once at module load. Tests may call _resetBackendForTesting().
let backend: SecretBackend = selectBackend();

/** Internal — for tests only. Re-reads SECRETS_BACKEND, clears cache and audit state. */
export function _resetBackendForTesting(): void {
  backend = selectBackend();
  clearSecretCache();
  _resetKeyAccessRecorderForTesting();
}

/** Classified by class only: exception text must never reach the audit trail. */
function errorCodeFor(err: unknown): KeyAccessErrorCode {
  if (err instanceof SecretNotFoundError) return "NOT_FOUND";
  if (err instanceof SecretDecryptError) return "DECRYPT_FAILED";
  return "BACKEND_ERROR";
}

/** `keyName` must be a constant in code, never request input (see audit.ts). */
function audit(
  service: SecretConsumer,
  keyName: string,
  errorCode: KeyAccessErrorCode | null,
): void {
  recordKeyAccess({ service, keyName, backend: backend.name, errorCode });
}

/** Cache, then the shared in-flight read, then the backend. */
function readSecret(name: string): Promise<string> {
  const cached = getCached(name);
  if (cached !== undefined) return Promise.resolve(cached);

  const existing = getInflight(name);
  if (existing) return existing;

  const p = (async () => {
    try {
      const value = await backend.getSecret(name);
      setCached(name, value);
      return value;
    } finally {
      clearInflight(name);
    }
  })();

  setInflight(name, p);
  return p;
}

/**
 * Fetch a secret by canonical name. Cached for 60 seconds. Concurrent reads
 * for the same key share a single in-flight Promise. Every caller is recorded
 * for itself, so cached and shared reads show up in the audit trail too.
 */
export async function getSecret(name: string, service: SecretConsumer): Promise<string> {
  try {
    const value = await readSecret(name);
    audit(service, name, null);
    return value;
  } catch (err: unknown) {
    audit(service, name, errorCodeFor(err));
    throw err;
  }
}

/**
 * Synchronous secret fetch for boot-time wiring (e.g. JWT secret needed
 * before the HTTP server starts). Only supported by backends that can serve
 * sync (env). Bypasses the cache write/read logic on miss but populates it.
 */
export function getSecretSync(name: string, service: SecretConsumer): string {
  try {
    let value = getCached(name);
    if (value === undefined) {
      value = backend.getSecretSync(name);
      setCached(name, value);
    }
    audit(service, name, null);
    return value;
  } catch (err: unknown) {
    audit(service, name, errorCodeFor(err));
    throw err;
  }
}

/** Clear the in-memory cache. Useful in tests and on SIGHUP. */
export function clearCache(): void {
  clearSecretCache();
}

export {
  SECRET_TTL_MS,
  SecretNotFoundError,
  EnvSecretBackend,
  AwsSecretsManagerBackend,
  DbSecretBackend,
};
export { encryptSecret, decryptSecret } from "./crypto.js";
export { assertCanSeal, isSealedToken, sealToken, openToken, TOKEN_UNREADABLE } from "./tokens.js";
export { BOOTSTRAP_SECRETS } from "./db.js";
export type { SecretBackend };

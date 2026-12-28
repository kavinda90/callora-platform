/**
 * CAL-019, CAL-058: a service doesn't start without the secrets that sign its logins
 * and links, nor in production with one that could be guessed. A bad setting then
 * shows at deploy time. The value itself is never logged.
 */
const MIN_LENGTH = 32;
const PLACEHOLDER = /change.?me|change.?this|replace|placeholder|example|generate|your[-_ ]|secret|password|^<.*>$/i;

/** Why the value is unfit to sign with, or null. */
export function weakSecret(value: string): string | null {
  const v = value.trim();
  if (v.length < MIN_LENGTH) return `is shorter than ${MIN_LENGTH} characters`;
  if (PLACEHOLDER.test(v)) return "still looks like a placeholder";
  if (new Set(v).size < 8) return "repeats the same few characters";
  return null;
}

/** What is wrong with the settings, one line for each secret. */
export function signingSecretProblems(
  required: readonly string[],
  optional: readonly string[] = [],
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const problems: string[] = [];
  const seen = new Map<string, string>();
  for (const name of [...required, ...optional]) {
    const value = env[name];
    if (!value) {
      if (required.includes(name)) problems.push(`${name} is not set`);
      continue;
    }
    if (env.NODE_ENV !== "production") continue;
    const weak = weakSecret(value);
    if (weak) problems.push(`${name} ${weak}`);
    if (!required.includes(name)) continue;
    // Customers' and operators' logins with one secret could pass for each other.
    const twin = seen.get(value.trim());
    if (twin) problems.push(`${name} is the same as ${twin}`);
    seen.set(value.trim(), name);
  }
  return problems;
}

/**
 * Ends the process when a signing secret is missing or, in production, weak.
 * Those of `inProduction` may be missing only in development (CAL-082).
 */
export function requireSigningSecrets(
  required: readonly string[],
  optional: readonly string[] = [],
  inProduction: readonly string[] = [],
): void {
  const production = process.env.NODE_ENV === "production";
  const problems = signingSecretProblems(production ? [...required, ...inProduction] : required, optional);
  if (!problems.length) return;
  for (const p of problems) console.error(`[Callora] FATAL: ${p}. Refusing to start.`);
  process.exit(1);
}

/**
 * Logs an error in production when DNC_HASH_PEPPER could be guessed, and goes on: saved
 * opt-outs match only with the pepper they were made with, so refusing to start would
 * push someone into changing it.
 */
export function warnWeakPepper(env: NodeJS.ProcessEnv = process.env): void {
  const value = env.DNC_HASH_PEPPER;
  const weak = value && env.NODE_ENV === "production" ? weakSecret(value) : null;
  if (weak) console.error(`[Callora] DNC_HASH_PEPPER ${weak}. Don't change it once numbers are saved: see docs/ops/DEPLOY_PROD.md.`);
}

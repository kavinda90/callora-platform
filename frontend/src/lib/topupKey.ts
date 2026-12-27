/**
 * One key per top-up attempt (CAL-091).
 *
 * The server charges at most once per key, so a key and its amount are kept
 * until the outcome is known: through double clicks, retries, reloads and other
 * tabs. Browser only. If storage is blocked the key lives in memory, and the
 * server still allows only one unfinished attempt per organisation.
 */

export interface TopupAttempt {
  key: string;
  amountCents: number;
}

export interface TopupRequest extends TopupAttempt {
  firstTopUp?: boolean;
}

export type TopupResult =
  | { status: "succeeded"; alreadyApplied: boolean }
  /** Final: nothing was charged, or the key can't be used for this amount. */
  | { status: "declined" | "expired" | "amount_mismatch"; error: string }
  | { status: "unfinished"; key: string; amountCents: number; error: string }
  /** The outcome is unknown, or the request was turned away. The key stays. */
  | { status: "pending" | "unknown" | "refused"; error: string };

export interface TopupReport {
  status: TopupResult["status"];
  /** What the person should read, if anything. */
  message: string | null;
  /** The amount the button must show from now on. */
  amountCents: number;
  /** True while an attempt is unfinished: the next press checks it. */
  unfinished: boolean;
}

export const UNKNOWN_OUTCOME =
  "We couldn't confirm this payment yet. Press the button again to check. You won't be charged twice.";

export const NOT_SENT =
  "We couldn't reach the server, so nothing was charged. Please try again.";

export function dollarsShort(cents: number): string {
  return `$${(cents / 100).toFixed(cents % 100 === 0 ? 0 : 2)}`;
}

/** Holds only what storage refused to save. `null` means "cleared". */
const memory = new Map<string, TopupAttempt | null>();

const storageName = (scope: string) => `callora:topup:${scope}`;

export function readTopup(scope: string): TopupAttempt | null {
  const held = memory.get(scope);
  if (held !== undefined) return held;
  try {
    const value: unknown = JSON.parse(window.localStorage.getItem(storageName(scope)) ?? "null");
    if (typeof value !== "object" || value === null) return null;
    const { key, amountCents } = value as Partial<TopupAttempt>;
    return typeof key === "string" && typeof amountCents === "number" ? { key, amountCents } : null;
  } catch {
    return null;
  }
}

function writeTopup(scope: string, attempt: TopupAttempt | null): void {
  try {
    if (attempt) window.localStorage.setItem(storageName(scope), JSON.stringify(attempt));
    else window.localStorage.removeItem(storageName(scope));
    memory.delete(scope);
  } catch {
    memory.set(scope, attempt);
  }
}

function newKey(): string {
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
  // `randomUUID` only exists on https and localhost.
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * One press of a pay button. `shownCents` is the amount on that button: nothing
 * with another amount is ever sent. `checking` says the button offered to check
 * an unfinished attempt. If `send` throws, the attempt stays stored.
 */
export async function payTopup({
  scope,
  shownCents,
  checking,
  firstTopUp,
  send,
}: {
  scope: string;
  shownCents: number;
  checking: boolean;
  firstTopUp?: boolean;
  send: (request: TopupRequest) => Promise<TopupResult>;
}): Promise<TopupReport> {
  let attempt = readTopup(scope);
  // Another tab, or an earlier visit, left an attempt with another amount.
  if (attempt && attempt.amountCents !== shownCents) return otherAmount(attempt.amountCents);
  // An earlier press left this attempt behind, so the person is told it's that one.
  let earlier = attempt !== null;
  // Settled in another tab since the button was drawn: don't start a new one.
  if (!attempt && checking) {
    return {
      status: "refused",
      message: "That payment is no longer waiting. Check your balance. Nothing was charged now.",
      amountCents: shownCents,
      unfinished: false,
    };
  }
  if (!attempt) {
    attempt = { key: newKey(), amountCents: shownCents };
    writeTopup(scope, attempt);
  }

  let result = await send({ ...attempt, firstTopUp });

  if (result.status === "unfinished") {
    // The server has another unfinished attempt, so ours was not charged.
    attempt = { key: result.key, amountCents: result.amountCents };
    writeTopup(scope, attempt);
    if (attempt.amountCents !== shownCents) return otherAmount(attempt.amountCents);
    earlier = true;
    result = await send({ ...attempt, firstTopUp });
    if (result.status === "unfinished") {
      writeTopup(scope, { key: result.key, amountCents: result.amountCents });
      return otherAmount(result.amountCents);
    }
  }

  const final =
    result.status === "succeeded" ||
    result.status === "declined" ||
    result.status === "expired" ||
    result.status === "amount_mismatch";
  // Only our own key: another tab may have started a new attempt meanwhile.
  if (final && readTopup(scope)?.key === attempt.key) writeTopup(scope, null);

  const amount = dollarsShort(attempt.amountCents);
  let message: string | null;
  if (result.status === "succeeded") {
    message = result.alreadyApplied
      ? `Your earlier ${amount} payment went through and is in your balance. Nothing was charged now.`
      : earlier
        ? `Your earlier ${amount} payment is complete and in your balance.`
        : null;
  } else {
    message = earlier ? `About your earlier ${amount} payment: ${result.error}` : result.error;
  }

  const stored = readTopup(scope);
  return {
    status: result.status,
    message,
    amountCents: stored?.amountCents ?? shownCents,
    unfinished: stored !== null,
  };
}

function otherAmount(amountCents: number): TopupReport {
  return {
    status: "unfinished",
    message: `An earlier ${dollarsShort(amountCents)} payment isn't confirmed yet. Nothing was charged now. Press the button to check it.`,
    amountCents,
    unfinished: true,
  };
}

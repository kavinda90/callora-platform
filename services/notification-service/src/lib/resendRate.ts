/**
 * CAL-192 — Resend allows our whole account 10 requests a second by default, so
 * every email request takes its turn here. When Resend still says that there were
 * too many, everybody waits as long as it asks for.
 *
 * In memory: all senders run in one process. Domain requests take no turn, because
 * someone is waiting for them; the two a second left over are theirs.
 * resend.com/docs/api-reference/rate-limit
 */
const GAP_MS = 1000 / 8;
/** Without a readable `retry-after`. */
const DEFAULT_HOLD_MS = 1_000;
const MAX_HOLD_MS = 60_000;

let nextTurn = 0;
let heldUntil = 0;

/** `retry-after` is in seconds. */
export function holdRequests(retryAfter: string | null, now = performance.now()): void {
  const seconds = retryAfter?.trim() ? Number(retryAfter) : NaN;
  const ms = Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : DEFAULT_HOLD_MS;
  heldUntil = Math.max(heldUntil, now + Math.min(Math.max(ms, GAP_MS), MAX_HOLD_MS));
}

/**
 * Times are from `performance.now()`, which doesn't change with the server's clock.
 *
 * True at this request's turn; false if that isn't before `deadline`, or `signal` aborts.
 */
export async function takeTurn(deadline: number, signal: AbortSignal): Promise<boolean> {
  for (;;) {
    if (signal.aborted) return false;
    const now = performance.now();
    const at = Math.max(now, nextTurn, heldUntil);
    if (at > deadline) return false;
    nextTurn = at + GAP_MS;
    if (at > now) await sleep(at - now, signal);
    // Not if everybody was told to wait meanwhile.
    if (!signal.aborted && performance.now() >= heldUntil) return true;
  }
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}

/** For tests. */
export function resetResendRate(): void {
  nextTurn = 0;
  heldUntil = 0;
}

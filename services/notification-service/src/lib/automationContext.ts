/**
 * CAL-169 — a run's context holds what its trigger passed and, under `_next`, when
 * its next step is due. Keys starting with "_" are ours: a trigger can't set one,
 * and none reaches merge tags or branches.
 */

/** The next step's time (ms) and how often it has been tried without success. */
export interface NextStep {
  at: number;
  tries: number;
}

export const publicContext = (context: unknown): Record<string, unknown> =>
  Object.fromEntries(Object.entries(context ?? {}).filter(([key]) => !key.startsWith("_")));

/** Null for a run from before CAL-169, which is never picked up. */
export function nextStepOf(context: unknown): NextStep | null {
  const next = (context as { _next?: { at?: unknown; tries?: unknown } } | null)?._next;
  return typeof next?.at === "number" ? { at: next.at, tries: Number(next.tries) || 0 } : null;
}

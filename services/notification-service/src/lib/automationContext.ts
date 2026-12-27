/**
 * CAL-169 — a run's context holds what its trigger passed and, under `_next`, when
 * its next step is due. Keys starting with "_" are ours: a trigger can't set one,
 * and none reaches merge tags or branches.
 */
import { z } from "zod";

/** The next step's time (ms) and how often it has been tried without success. */
export interface NextStep {
  at: number;
  tries: number;
}

/** A trigger's data goes into emails: nested or very long values could use up the memory. */
const MAX_VALUE = 500;

export const publicContext = (context: unknown): Record<string, unknown> =>
  Object.fromEntries(
    Object.entries(context ?? {}).flatMap(([key, value]): Array<[string, unknown]> => {
      if (key.startsWith("_")) return [];
      if (typeof value === "string") {
        // The database refuses half an emoji.
        return [[key, value.slice(0, MAX_VALUE).replace(/[\uD800-\uDBFF]$/, "")]];
      }
      return typeof value === "number" || typeof value === "boolean" ? [[key, value]] : [];
    }),
  );

const address = z.string().trim().max(320).email();

/**
 * One address and nothing else, or null. A name or a second address would get
 * past the opt-out list, which is asked about the whole text.
 */
export function plainAddress(value: unknown): string | null {
  const parsed = address.safeParse(value);
  return parsed.success ? parsed.data : null;
}

/** Null for a run from before CAL-169, which is never picked up. */
export function nextStepOf(context: unknown): NextStep | null {
  const next = (context as { _next?: { at?: unknown; tries?: unknown } } | null)?._next;
  return typeof next?.at === "number" ? { at: next.at, tries: Number(next.tries) || 0 } : null;
}

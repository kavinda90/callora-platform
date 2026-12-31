import type { PlanLimits } from "@/app/actions/plan";

const count = (n: number) => n.toLocaleString("en-US");
const large = (n: number) => (n >= 1_000_000 ? `${count(n / 1_000_000)} million` : count(n));

/**
 * A plan's monthly limits, one text for each, wherever a plan is chosen (CAL-303).
 * Not its emails: customers can't send any yet. Add them when sending is switched on.
 */
export function planLimitTexts({ calls, minutes, leads, searches, aiTokens, people }: PlanLimits): string[] {
  const of = (limit: number | null, what: string) => (limit === null ? `Unlimited ${what}` : `${large(limit)} ${what}`);
  return [
    `${count(calls)} calls a month${minutes === null ? "" : `, up to ${count(minutes)} minutes`}`,
    `${count(leads)} leads a month`,
    of(searches, "lead searches a month"),
    of(aiTokens, "AI tokens a month (a token is a word or part of one that the AI reads or writes)"),
    people === null ? "Any number of people" : people === 1 ? "One person" : `Up to ${people} people`,
  ];
}

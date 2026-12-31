/** CAL-303: what a customer reads about a plan before choosing it. */
import { expect, it } from "vitest";
import { planLimitTexts } from "../frontend/src/lib/plan-limits";

const starter = { calls: 500, minutes: 600, leads: 1_000, searches: 150, aiTokens: 10_000_000, emails: 5_000, people: 3 };

it("names every limit, but no emails while none can be sent", () => {
  expect(planLimitTexts(starter)).toEqual([
    "500 calls a month, up to 600 minutes",
    "1,000 leads a month",
    "150 lead searches a month",
    "10 million AI tokens a month (a token is a word or part of one that the AI reads or writes)",
    "Up to 3 people",
  ]);
});

it("a missing limit is unlimited, and 0 isn't", () => {
  const texts = planLimitTexts({ ...starter, minutes: null, searches: null, aiTokens: 0, people: null });
  expect(texts).toEqual(["500 calls a month", "1,000 leads a month", "Unlimited lead searches a month", expect.stringMatching(/^0 AI tokens/), "Any number of people"]);
});

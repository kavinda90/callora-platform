/** CAL-289 — what a call cost Callora includes the phone line, by the started minute. */
import { expect, it } from "vitest";
import { readResult } from "../lib/vapiEvent.js";

it.each([
  ["no answer", { cost: 0 }, 0],
  ["one second", { cost: 0.1, durationSeconds: 1 }, 11],
  ["a whole minute", { cost: 0.1, durationSeconds: 60 }, 11],
  ["a second more", { cost: 0.1, durationSeconds: 61 }, 13],
  ["five minutes", { cost: 0.5, durationSeconds: 300 }, 57],
  ["Vapi gives no price yet", { durationSeconds: 60 }, null],
])("%s", (_what, source, cents) => {
  expect(readResult(source).vapiCostCents).toBe(cents);
});

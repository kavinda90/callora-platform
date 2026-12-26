import { expect, it } from "vitest";
import { isWithinWindow } from "../lib/coldEmailWindow.js";

const window = (sendingStartHour: number, sendingEndHour: number) => ({
  sendingDays: [6], // Saturday
  sendingStartHour,
  sendingEndHour,
  defaultTimezone: "UTC",
});

// Fails with `hour12: false` on Node 20, which CI uses.
it("the hour after midnight is hour 0 of the new day", () => {
  const at = new Date("2026-12-26T00:01:00Z");
  expect(isWithinWindow(at, window(0, 24))).toBe(true);
  expect(isWithinWindow(at, window(0, 1))).toBe(true);
  expect(isWithinWindow(at, window(9, 17))).toBe(false);
  expect(isWithinWindow(new Date("2026-12-25T23:59:00Z"), window(0, 24))).toBe(false);
});

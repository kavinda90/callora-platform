// CAL-090: tests must pass at any time of day, so calling hours are open here.
// callClaim, callingHours and orgClosedDial test the real rule at a fixed time.
import { vi } from "vitest";

vi.mock("../../compliance/callingHours.js", async (original) => ({
  ...(await original<object>()),
  assertCallingHours: () => undefined,
}));

// CAL-173: which countries are called. The hours are in callingHours.test.ts.
import { describe, it, expect, vi } from "vitest";
import { complianceCheck } from "../compliance/index.js";

describe("complianceCheck", () => {
  it.each([
    ["+14155550100", undefined],
    ["+14165550100", undefined],
    ["+6561234567", undefined],
    ["+442079460958", "country_not_called"],
    ["+60123456789", "country_not_called"],
    ["+18765550100", "country_not_called"],
    ["+6541234567", "country_not_called"],
    ["+19005550100", "premium_rate_blocked"],
    ["4155550100", "invalid_phone_format"],
  ])("%s: %s", async (phone, reason) => {
    for (const level of ["log", "warn"] as const) vi.spyOn(console, level).mockImplementation(() => undefined);
    const { allowed, reason: why } = await complianceCheck(phone, "org");
    expect([allowed, why]).toEqual([!reason, reason]);
    vi.restoreAllMocks();
  });
});

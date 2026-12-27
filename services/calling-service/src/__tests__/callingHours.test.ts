// CAL-090: the rule every dialled call must pass.
import { describe, it, expect, vi } from "vitest";
import { assertCallingHours, OutsideCallingHoursError } from "../compliance/callingHours.js";

vi.unmock("../compliance/callingHours.js");

const refusal = (phone: string, state: string | null, at: string) => {
  try {
    assertCallingHours(phone, state, new Date(at));
    return null;
  } catch (err) {
    return err as OutsideCallingHoursError;
  }
};

describe("assertCallingHours", () => {
  it.each([
    ["California at 8:00", "+14155552671", null, "2027-01-15T16:00:00Z"],
    ["California at 20:59", "+14155552671", null, "2027-01-16T04:59:00Z"],
    ["both the area code's and the lead's state", "+14155552671", "NY", "2027-01-15T16:00:00Z"],
    ["an unknown area code and the lead's state", "+14635550100", " ny ", "2027-01-15T16:00:00Z"],
    ["an unknown area code at 11:00 in New York", "+14635550100", null, "2027-01-15T16:00:00Z"],
  ])("allowed: %s", (_what, phone, state, at) => expect(refusal(phone, state, at)).toBeNull());

  it.each([
    ["California at 7:59", "+14155552671", null, "2027-01-15T15:59:00Z", "2027-01-15T16:00:00.000Z"],
    ["New York, but a Californian number", "+14155552671", "NY", "2027-01-15T13:00:00Z", "2027-01-15T16:00:00.000Z"],
    ["California, but it is 21:00 in the lead's state", "+14155552671", "NY", "2027-01-16T02:00:00Z", "2027-01-16T16:00:00.000Z"],
    ["a state we don't know, with a Hawaiian number", "+18085550100", "Hawaii", "2027-01-15T17:59:00Z", "2027-01-15T18:00:00.000Z"],
    ["an empty state", "+18085550100", "", "2027-01-15T17:59:00Z", "2027-01-15T18:00:00.000Z"],
    ["California at 21:00", "+14155552671", null, "2027-01-16T05:00:00Z", "2027-01-16T16:00:00.000Z"],
    ["Florida stops at 20:00", "+13055550100", null, "2027-01-16T01:00:00Z", "2027-01-16T14:00:00.000Z"],
    ["an unknown area code, although it is 8:00 in the lead's state", "+14635550100", "NY", "2027-01-15T13:00:00Z", "2027-01-15T16:00:00.000Z"],
    ["6:30 in California, with a province stored", "+13505550100", "ON", "2027-01-15T14:30:00Z", "2027-01-15T16:00:00.000Z"],
    ["5:30 in California, with a province stored", "+13505550100", "NL", "2027-01-15T13:30:00Z", "2027-01-15T16:00:00.000Z"],
    ["21:45 in Florida, with a province stored", "+16565550100", "AB", "2027-07-15T01:45:00Z", "2027-07-15T15:30:00.000Z"],
    ["an unknown area code at 10:59 in New York", "+14635550100", null, "2027-01-15T15:59:00Z", "2027-01-15T16:00:00.000Z"],
  ])("refused with the next time: %s", (_what, phone, state, at, next) => {
    const err = refusal(phone, state, at);
    expect(err).toBeInstanceOf(OutsideCallingHoursError);
    expect(err!.nextAt.toISOString()).toBe(next);
  });

  it.each([
    ["+14165550100", "2027-01-15T14:00:00Z", "Friday, 9:30 AM EST"],
    ["+6561234567", "2027-01-15T15:00:00Z", "Saturday, 10:00 AM GMT+8"],
  ])("Canada and Singapore (CAL-173): %s", (phone, at, from) => {
    expect(refusal(phone, "CA", "2027-01-15T18:30:00Z") === null).toBe(phone.startsWith("+1"));
    expect(refusal(phone, null, at)!.message.replace(/\s/g, " ")).toBe(
      `It's outside calling hours for this number. You can call it from ${from}.`,
    );
  });

  it("says when, in the time of the number", () => {
    expect(refusal("+14155552671", null, "2027-01-15T15:00:00Z")!.message.replace(/\s/g, " ")).toBe(
      "It's outside calling hours for this number. You can call it from Friday, 8:00 AM PST.",
    );
  });
});

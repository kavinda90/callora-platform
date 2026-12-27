/** CAL-164 — calling hours where the person is, and the strictest when we don't know where. */
import { describe, expect, it } from "vitest";
import { callCountry, callStates } from "@callora/shared";
import { inferStateFromAreaCode, isWithinAllowedWindow, nextAllowedWindow } from "../lib/callWindow.js";

// In winter New York is UTC-5, in summer UTC-4.
const WINTER = "2027-01-12";
const SUMMER = "2027-07-13";
const open = (state: string | null, day: string, utc: string) => isWithinAllowedWindow(state, new Date(`${day}T${utc}:00Z`));

describe("calling hours", () => {
  it.each([
    [null, WINTER, "15:59", false], // 7:59 in Los Angeles
    [null, WINTER, "16:00", true],
    [null, WINTER, "00:59", true], // 19:59 in New York
    [null, WINTER, "01:00", false],
    [null, SUMMER, "14:59", false],
    [null, SUMMER, "15:00", true],
    [null, SUMMER, "23:59", true],
    [null, SUMMER, "00:00", false],
    ["??", WINTER, "13:05", false],
    ["CA", WINTER, "15:59", false],
    ["CA", WINTER, "16:00", true],
    ["NY", WINTER, "13:00", true],
    ["NY", WINTER, "01:59", true],
    ["NY", WINTER, "02:00", false],
    ["MA", WINTER, "01:00", false], // until 20:00
    // Two time zones: open in both.
    ["TX", WINTER, "14:30", false], // 7:30 in El Paso
    ["TX", WINTER, "15:00", true],
    ["FL", WINTER, "13:30", false], // 7:30 in Pensacola
    ["TN", WINTER, "02:30", false], // 21:30 in Knoxville
    ["HI", WINTER, "17:59", false],
    ["AZ", WINTER, "03:30", true],
    ["AZ", SUMMER, "03:30", false], // 21:30 in the Navajo Nation
    ["OR", WINTER, "04:30", false], // 21:30 in Ontario
    ["NV", WINTER, "04:30", false], // 21:30 in West Wendover
    ["AK", WINTER, "17:30", false], // 7:30 in Adak
    ["GU", WINTER, "16:00", false], // 2:00 the next day
    ["GU", WINTER, "22:00", true],
    ["AS", WINTER, "18:59", false],
    ["PR", WINTER, "12:00", true],
    ["PR", WINTER, "01:00", false],
  ])("state %s on %s at %s UTC: %s", (state, day, utc, expected) => expect(open(state, day, utc)).toBe(expected));

  it("next: now if open, or else the exact start", () => {
    const at = (iso: string) => new Date(iso);
    expect(nextAllowedWindow("CA", at("2027-01-12T18:07:03Z"))).toEqual(at("2027-01-12T18:07:03Z"));
    expect(nextAllowedWindow("CA", at("2027-01-12T10:07:03Z"))).toEqual(at("2027-01-12T16:00:00Z"));
    expect(nextAllowedWindow("FL", at("2027-01-12T10:07:03Z"))).toEqual(at("2027-01-12T14:00:00Z"));
    expect(nextAllowedWindow(null, at("2027-01-12T05:00:00Z"))).toEqual(at("2027-01-12T16:00:00Z"));
    expect(nextAllowedWindow(null, at("2027-03-13T23:00:00Z"))).toEqual(at("2027-03-13T23:00:00Z"));
    // The night the clocks change.
    expect(nextAllowedWindow(null, at("2027-03-14T02:00:00Z"))).toEqual(at("2027-03-14T15:00:00Z"));
  });
});

it.each([
  ["(424) 555-0100", "CA"], ["+1 628 555 0100", "CA"], ["16695550100", "CA"], ["983-555-0100", "CO"],
  ["671-555-0100", "GU"], ["+1 670 555 0100", "MP"], ["684 555 0100", "AS"], ["787-555-0100", "PR"], ["340-555-0100", "VI"],
  ["+44 20 7946 0958", null], ["+33 1 23 45 67 89", null], ["+2075550100", null], ["+1 416 555 0100", "ON"], ["807-555-0100", "ON_NORTHWEST"], ["+65 6123 4567", "SG"], ["+1 876 555 0100", null], ["+1 600 555 0100", null], ["", null],
])("%s is in %s", (phone, state) => expect(inferStateFromAreaCode(phone)).toBe(state));

// 2027-01-12 is a Tuesday, 2027-01-16 a Saturday.
describe("Canada and Singapore (CAL-173)", () => {
  const SAT = "2027-01-16", SUN = "2027-01-17", MON = "2027-01-18";
  it.each([
    ["ON", WINTER, "14:29", false], // 9:29 in Toronto
    ["ON", WINTER, "14:30", true],
    ["ON", WINTER, "00:59", true], // 19:59 on Monday
    ["ON", WINTER, "01:00", false],
    ["ON", SUMMER, "13:30", true],
    ["ON", SAT, "14:59", false],
    ["ON", SAT, "15:00", true],
    ["ON", SAT, "22:00", false], // 17:00
    ["ON", SUN, "17:59", false], // 12:59
    ["ON", SUN, "18:00", true],
    ["ON", SUN, "22:00", false],
    ["ON", MON, "00:30", false], // still Sunday in Toronto
    ["NL", WINTER, "13:15", false], // 9:15 in Labrador
    ["NL", WINTER, "23:15", true],
    ["NL", WINTER, "23:30", false], // 20:00 in St. John's
    // Summer time all year; older time zone data opens later, never earlier.
    ["AB", WINTER, "15:15", false], // 9:15
    ["AB", WINTER, "16:30", true],
    ["AB", WINTER, "02:15", false], // 20:15
    ["BC", WINTER, "16:15", false],
    ["BC", WINTER, "17:30", true],
    ["BC", WINTER, "02:15", false],
    ["MB", WINTER, "15:30", true],
    ["MB", WINTER, "01:15", false],
    ["SK", SUMMER, "15:30", true],
    ["SK", SUMMER, "15:15", false],
    ["YT", WINTER, "16:30", true],
    ["YT", WINTER, "01:00", false], // 20:00 in Iqaluit
    ["SG", WINTER, "00:59", false], // 8:59
    ["SG", WINTER, "01:00", true],
    ["SG", WINTER, "11:59", true],
    ["SG", WINTER, "12:00", false],
    ["SG", SAT, "01:30", false], // 9:30 on Saturday
    ["SG", SAT, "02:00", true],
    ["SG", SUN, "10:00", false], // 18:00
  ])("%s on %s at %s UTC: %s", (state, day, utc, expected) => expect(open(state, day, utc)).toBe(expected));

  it("next: over the weekend, too", () => {
    const next = (state: string, iso: string) => nextAllowedWindow(state, new Date(iso)).toISOString();
    expect(next("SG", "2027-01-15T12:30:00Z")).toBe("2027-01-16T02:00:00.000Z");
    expect(next("ON", "2027-01-16T23:00:00Z")).toBe("2027-01-17T18:00:00.000Z");
    expect(next("ON", "2027-01-17T22:00:00Z")).toBe("2027-01-18T14:30:00.000Z");
  });

  it("next: also when two places are seldom open together", () => {
    const states = callStates("+16715550100", "ON"); // Guam
    const at = nextAllowedWindow(states, new Date("2027-01-16T01:00:00Z"));
    expect(at.toISOString()).toBe("2027-01-18T22:00:00.000Z");
  });

  it("a stored state or province counts with the number's, but not for Singapore", () => {
    expect(callStates("+14165550100", "bc")).toEqual(["ON", "BC"]);
    expect(callStates("+12125550100", "ON")).toEqual(["NY", "ON"]);
    expect(callStates("+6561234567", "CA")).toEqual(["SG"]);
    expect(callStates("+12125550100", "SG")).toEqual(["NY"]);
  });

  it.each([
    ["+14155550100", "US"], ["+18005550100", "US"], ["+17875550100", "US"], ["+14165550100", "CA"], ["+18675550100", "CA"],
    ["+6561234567", "SG"], ["+6591234567", "SG"], ["+6541234567", null], ["+65612345678", null], ["+6518001234567", null],
    ["+18765550100", null], ["+18095550100", null], ["+16225550100", null], ["+442079460958", null], ["+60123456789", null], ["", null],
  ])("%s: %s", (phone, country) => expect(callCountry(phone)).toBe(country));

  it("somewhere in the week every region can be called", () => {
    for (const phone of ["+16045550100", "+13065550100", "+18075550100", "+14185550100", "+18675550100", "+17095550100"]) {
      const at = nextAllowedWindow(callStates(phone, null), new Date("2027-01-12T06:00:00Z"));
      expect(isWithinAllowedWindow(callStates(phone, null), at)).toBe(true);
    }
  });
});

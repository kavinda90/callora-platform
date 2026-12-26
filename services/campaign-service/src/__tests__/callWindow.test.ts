/** CAL-164 — calling hours where the person is, and the strictest when we don't know where. */
import { describe, expect, it } from "vitest";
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
  ["+44 20 7946 0958", null], ["+33 1 23 45 67 89", null], ["+2075550100", null], ["+1 416 555 0100", null], ["", null],
])("%s is in %s", (phone, state) => expect(inferStateFromAreaCode(phone)).toBe(state));

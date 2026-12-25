/** CAL-033 — classification of `email.bounced` by `data.bounce.type` (D-005). */
import { describe, it, expect } from "vitest";
import { classifyBounce } from "../lib/bounceType.js";

const classify = (type: unknown) => classifyBounce({ bounce: { type } });
const missing = { kind: "unrecognised", problem: "missing" };

describe("classifyBounce", () => {
  it.each(["Permanent", "permanent", "PERMANENT", "pErMaNeNt"])("%s is permanent", (type) => {
    expect(classify(type)).toEqual({ kind: "permanent" });
  });

  it.each(["Transient", "Temporary", "Undetermined", "transient", "TEMPORARY", "uNdEtErMiNeD"])(
    "%s is temporary",
    (type) => {
      expect(classify(type)).toEqual({ kind: "temporary" });
    },
  );

  it.each<[string, Record<string, unknown>]>([
    ["no bounce", {}],
    ["bounce null", { bounce: null }],
    ["bounce a string", { bounce: "Permanent" }],
    ["bounce a number", { bounce: 1 }],
    ["bounce an array", { bounce: [{ type: "Permanent" }] }],
    ["no type", { bounce: { subType: "General" } }],
    ["type null", { bounce: { type: null } }],
    ["type only outside bounce", { type: "Permanent", bounce_type: "Permanent" }],
  ])("%s is unrecognised and missing", (_label, data) => {
    expect(classifyBounce(data)).toEqual(missing);
  });

  it.each(["Weird", "Hard", "a", "x".repeat(32)])("echoes the unknown value %s (1 to 32 letters)", (value) => {
    expect(classify(value)).toStrictEqual({ kind: "unrecognised", problem: "unknown", value });
  });

  it.each<[string, unknown]>([
    ["empty", ""],
    ["33 letters", "x".repeat(33)],
    ["an address", "bounce for gone@example.test"],
    ["a bare address", "gone@example.test"],
    ["letters and a space", "Permanent "],
    ["a trailing newline", "Weird\n"],
    ["digits", "550"],
    ["a hyphen", "Hard-Bounce"],
    ["non-ASCII letters", "Pérmanent"],
    ["a number", 1],
    ["a boolean", true],
    ["an object", { name: "Permanent" }],
    ["an array", ["Permanent"]],
  ])("does not echo %s", (_label, type) => {
    expect(classify(type)).toStrictEqual({ kind: "unrecognised", problem: "unknown" });
  });
});

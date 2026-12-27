import { describe, expect, it } from "vitest";
import { BRANCH_FIELDS as offered } from "../frontend/src/app/(dashboard)/email-marketing/automations/triggers";
import {
  BRANCH_FIELDS,
  branchMatches,
  conditionProblem,
} from "../services/notification-service/src/lib/branchFields";

const contact = { businessName: "Best Bakery", email: "a@b.test", tags: ["VIP", "north"] };
const is = (field: string, value: string) => ({ field, op: "=", value });

describe("branches of an automation (CAL-200)", () => {
  it("the page offers what the server takes", () => {
    expect(Object.keys(offered)).toEqual([...BRANCH_FIELDS]);
  });

  it.each(BRANCH_FIELDS)("%s is taken with a value only", (field) => {
    expect(conditionProblem(is(field, "x"))).toBeNull();
    for (const value of ["", "  ", undefined, 5, "x".repeat(501)]) expect(conditionProblem({ field, value })).toEqual(expect.any(String));
  });

  it.each(["plan", "", "_next", "tags", "constructor", undefined])("%s is refused", (field) => {
    expect(conditionProblem({ field, value: "x" })).toContain("business name");
  });

  it.each([
    ["businessName", " best bakery", true],
    ["businessName", "Best", false],
    ["email", "A@b.test", true],
    ["tag", "vip", true],
    ["tag", "vi", false],
    ["tag", "south", false],
  ])("%s = %j: %s", (field, value, expected) => {
    expect(branchMatches(is(field, value), contact, { email: contact.email })).toBe(expected);
  });

  it("without a contact only the run's own data counts", () => {
    expect(branchMatches(is("email", "a@b.test"), null, { email: "a@b.test" })).toBe(true);
    expect(branchMatches(is("tag", "vip"), null, { tag: "vip" })).toBe(false);
    expect(branchMatches(is("businessName", "x"), null, { businessName: "x" })).toBe(false);
  });

  it("another comparison never matches", () => {
    expect(branchMatches({ field: "tag", op: "!=", value: "vip" }, contact, {})).toBe(false);
  });
});

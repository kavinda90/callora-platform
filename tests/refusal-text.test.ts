/** CAL-195: the refusals every service answers in the same words are explained to the customer. */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { refusalText } from "../frontend/src/lib/refusal";

it.each([
  [429, { error: "RATE_LIMITED", retryAfter: 5 }, /wait a minute/],
  [429, { error: "Rate limit exceeded." }, /wait a minute/],
  [402, { error: "Payment required", status: "PAST_DUE" }, /Billing page/],
  [402, { error: "Organization access blocked", status: "SUSPENDED" }, /contact support/],
  [402, { error: "Organization access blocked", status: "CANCELED" }, /contact support/],
])("%i %j is explained", (status, data, text) => expect(refusalText(status, data)).toMatch(text));

it.each([
  [429, { error: "quota_exceeded" }],
  [402, { error: "spend_cap_exceeded" }],
  [400, { error: "RATE_LIMITED" }],
  [402, "a page"],
  [429, null],
  [402, undefined],
])("%i %j is left alone", (status, data) => expect(refusalText(status, data as never)).toBeUndefined());

it("the services still use these words", () => {
  const root = join(__dirname, "..");
  const files = execFileSync("git", ["ls-files", "services/*/src/*.ts", "bundles/*/src/*.ts"], { cwd: root, encoding: "utf8" })
    .split("\n")
    .filter((f) => f && !f.includes("__tests__"));
  const text = files.map((f) => readFileSync(join(root, f), "utf8")).join("\n");
  for (const words of ['error: "RATE_LIMITED"', 'error: "Rate limit exceeded."', 'error: "Payment required",\n      status: orgStatus']) {
    expect(text).toContain(words);
  }
});

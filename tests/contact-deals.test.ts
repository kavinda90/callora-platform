/**
 * CAL-120 — a contact's deals are read for one organisation. An old wrong link can
 * lead from a customer's lead to another customer's contact, and so to its deals.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";

const ROOT = join(__dirname, "..");

it("a contact's deals are always read with the organisation", () => {
  const files = execFileSync("git", ["ls-files", "services/*/src/**/*.ts"], { cwd: ROOT, encoding: "utf8" })
    .split("\n")
    .filter((file) => file && !file.includes("__tests__"));
  const reads = files.flatMap((file) =>
    [...readFileSync(join(ROOT, file), "utf8").matchAll(/\bdeals: (true|\{.{0,60})/gs)].map(([text]) => ({ file, text })),
  );
  expect(reads.length).toBeGreaterThanOrEqual(5);
  expect(reads.filter(({ text }) => !/^deals: \{\s*where: \{ organizationId\b/.test(text))).toEqual([]);
});

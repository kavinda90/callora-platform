/**
 * CAL-166: the links in our emails lead to the app. Production gives `edge`, where
 * this service runs, TENANT_APP_ORIGIN and no APP_URL.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, it } from "vitest";

it("every link is built from TENANT_APP_ORIGIN, which edge has", () => {
  const code = readFileSync(resolve(__dirname, "../routes/auth.ts"), "utf8");
  expect([...code.matchAll(/`\$\{(\w+)\}\/[\w-]+\?token=/g)].map((m) => m[1])).toEqual(["TENANT_APP_ORIGIN", "TENANT_APP_ORIGIN"]);
  expect(code).not.toMatch(/env\.APP_URL/);
  for (const file of ["docker-compose.compact.yml", "docker-compose.tiny.yml"]) {
    const edge = readFileSync(resolve(__dirname, "../../../..", file), "utf8").split("\n  edge:\n")[1].split(/\n  \w+:\n/)[0];
    expect(edge).toContain("TENANT_APP_ORIGIN: ${TENANT_APP_ORIGIN}");
  }
});

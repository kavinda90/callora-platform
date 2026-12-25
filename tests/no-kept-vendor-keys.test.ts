// CAL-073: a key, or a client built from one, must not be kept at module level.
// It would survive a rotation and leave no KeyAccessLog row after the first use.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, it } from "vitest";

const ROOT = resolve(__dirname, "..");
const KEPT = /^(?:let|var)\s+\w*(?:key|secret|model|client|stripe)\w*\b[^\n]*/gim;
const ALLOWED: Record<string, string> = {
  // Still reads process.env; CAL-074 moves it to getSecret.
  "services/crm-service/src/lib/stripe.ts": "CAL-074",
  "services/api-gateway/src/lib/redis.ts": "a Redis connection, not a vendor client",
};

it("the pattern finds the forms that were removed", () => {
  for (const line of [
    "let cachedModel: GenerativeModel | null = null;",
    "let cachedKey: string | null = null;",
    "let _stripe: Stripe | null = null;",
  ]) expect(line.match(KEPT)).not.toBeNull();
});

it("no service keeps a vendor key or client", () => {
  const files = execFileSync("git", ["ls-files", "services/*/src/**.ts"], { cwd: ROOT, encoding: "utf8" })
    .split("\n")
    .filter((f) => f && !f.includes("__tests__"));
  expect(files.length).toBeGreaterThan(100);
  const found = files
    .filter((f) => !(f in ALLOWED))
    .flatMap((f) => (readFileSync(resolve(ROOT, f), "utf8").match(KEPT) ?? []).map((line) => `${f}: ${line}`));
  expect(found).toEqual([]);
});

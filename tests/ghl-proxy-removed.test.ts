/**
 * CAL-068 guard: the gateway and the edge bundle must not proxy the removed
 * unauthenticated GHL prefixes again. A plain source check.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

describe.each(["services/api-gateway/src/index.ts", "bundles/edge/src/index.ts"])("%s", (file) => {
  const source = readFileSync(join(__dirname, "..", file), "utf8");

  it("still proxies the GHL OAuth callback (so this is the route table)", () => {
    expect(source).toContain("/api/ghl-oauth");
  });

  it.each(["ghl-embed", "ghl-workflow"])("does not mention %s", (prefix) => {
    expect(source).not.toContain(prefix);
  });
});

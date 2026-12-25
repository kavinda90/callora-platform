/**
 * CAL-170 — links carry tokens in their query (password reset, unsubscribe,
 * OAuth). Caddy logs requests in two places, the site's log and, for errors, the
 * default one; both must leave the query out.
 */
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

const file = readFileSync(new URL("../Caddyfile", import.meta.url), "utf8");
/** Each `log { … }` block, up to the closing brace at its own indentation. */
const logs = [...file.matchAll(/^(\t+)log \{\n([\s\S]*?)^\1\}/gm)].map((m) => m[2]);

it("filters both the default log and the site's", () => {
  expect(file.match(/^\s*log\b/gm)).toHaveLength(2);
  expect(logs).toHaveLength(2);
});

it.each(["request>uri", "request>headers>Referer", "resp_headers>Location"])("%s is logged without its query", (field) => {
  for (const log of logs) {
    expect(log).toMatch(/format filter \{\s+wrap json/);
    expect(log).toContain(`${field} regexp [?].* ?...`);
  }
});

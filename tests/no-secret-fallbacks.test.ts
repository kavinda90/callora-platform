/**
 * CAL-019 regression guard: no secret may default to a hard-coded string.
 *
 * `process.env.NEXTAUTH_SECRET || "fallback_secret"` meant any container started
 * without the variable accepted tokens anyone could sign. Secrets must be read
 * without a literal default and fail closed when missing.
 */
import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const ROOT = join(__dirname, "..");
const SCAN = ["services", "bundles", "shared/src"];
const SKIP = new Set(["node_modules", "dist", "__tests__", "generated", ".next"]);
// Config selectors whose names match the pattern but aren't secrets.
const NOT_SECRETS = new Set(["SECRETS_BACKEND"]);

// process.env.<…SECRET…|…KEY…|…TOKEN…|…PEPPER…|…PASSWORD…> followed (possibly after other
// env lookups) by `||` or `??` and a string literal.
const FALLBACK =
  /process\.env\.([A-Z0-9_]*(?:SECRET|_KEY|TOKEN|PEPPER|PASSWORD)[A-Z0-9_]*)(?:\s*(?:\|\||\?\?)\s*process\.env\.[A-Z0-9_]+)*\s*(?:\|\||\?\?)\s*["'`]/g;

function* sourceFiles(dir: string): Generator<string> {
  for (const name of readdirSync(dir)) {
    if (SKIP.has(name)) continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) yield* sourceFiles(p);
    else if (/\.(ts|tsx|js|mjs)$/.test(name)) yield p;
  }
}

describe("secrets have no hard-coded fallbacks", () => {
  it("no process.env secret defaults to a string literal", () => {
    const hits: string[] = [];
    for (const base of SCAN) {
      for (const file of sourceFiles(join(ROOT, base))) {
        const src = readFileSync(file, "utf8");
        for (const m of src.matchAll(FALLBACK)) {
          if (NOT_SECRETS.has(m[1])) continue;
          const line = src.slice(0, m.index).split("\n").length;
          hits.push(`${relative(ROOT, file)}:${line}  ${m[1]}`);
        }
      }
    }
    expect(hits, `Secrets with literal fallbacks:\n${hits.join("\n")}`).toEqual([]);
  });

  it("the known fallback strings are gone from source", () => {
    const banned = ["fallback_secret", "platform_fallback_secret", "dev-state-secret", "fallback_track_secret"];
    const hits: string[] = [];
    for (const base of SCAN) {
      for (const file of sourceFiles(join(ROOT, base))) {
        const src = readFileSync(file, "utf8");
        for (const b of banned) if (src.includes(`"${b}"`)) hits.push(`${relative(ROOT, file)}: "${b}"`);
      }
    }
    expect(hits).toEqual([]);
  });
});

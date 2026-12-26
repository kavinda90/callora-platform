/**
 * CAL-097, criterion 1: `parsePhone` in shared/src/phone.ts is the one place
 * that decides how a typed number is read. This fails when another formatter
 * appears, and when one listed below goes away without leaving the list.
 *
 * It reads source text, so it can only know the usual shapes: a regex that
 * keeps digits or strips number punctuation, a `+1` put in front, or a function
 * named for formatting a phone number. A formatter written some other way gets
 * past it.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = resolve(__dirname, "..");

const SHAPES: RegExp[] = [
  // `\D`, or a class of "everything but digits": /[^0-9+]/, /[^\d]/, SQL '[^0-9]'.
  // A class that also keeps letters is about names, not numbers.
  /\\D(?=[+*]?\/)|\[\^(?![^\]\n]*[a-zA-Z]-[a-zA-Z])[^\]\n]{0,12}?(?:\\d|0-9)/,
  // Keeping the digits one by one.
  /\.match(?:All)?\(\s*\/(?:\\d|\[0-9\])\+?\/g/,
  // Stripping the punctuation people put in numbers: /[\s()-]/g.
  /\/\[(?=[^\]\n]*\\?\()(?=[^\]\n]*\\?\))(?=[^\]\n]*(?:\\s| |-))[^\]\n]*\][+*]?\/g/,
  // Putting a country code in front.
  /["'`]\+1["'`]|`\+1\$\{|`\+\$\{/,
  // Named for the job.
  /\b(?:function|const|let)\s+(?:normali[sz]e|format|canonical(?:i[sz]e)?|clean|saniti[sz]e|parse|to)_?(?:Phone|E164|Msisdn)\w*/i,
];

/** Lines of code, comments aside, that look like a phone formatter. */
function formatterLines(source: string): string[] {
  return source
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => !/^(\/\/|\*|\/\*)/.test(line))
    .filter((line) => SHAPES.some((shape) => shape.test(line)));
}

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    if (["node_modules", "dist", "generated", "__tests__", ".next", "migrations"].includes(name)) return [];
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sources(path);
    return /\.(ts|tsx|js|jsx|mjs|cjs)$/.test(name) && !/\.(test|spec)\./.test(name) ? [path] : [];
  });
}

const FOLDERS = [
  ...["services", "bundles"].flatMap((group) =>
    readdirSync(join(ROOT, group))
      .map((name) => join(ROOT, group, name, "src"))
      .filter((path) => statSync(path, { throwIfNoEntry: false })?.isDirectory())
  ),
  join(ROOT, "shared/src"),
  join(ROOT, "frontend/src"),
];

/**
 * What exists today: the file, how many lines of it match, and why that is
 * allowed. A line for a later task of CAL-097 leaves the list with that task.
 */
const ALLOWED: Record<string, [lines: number, why: string]> = {
  // The parser itself.
  "shared/src/phone.ts": [8, "parsePhone, parsePhoneToBlock, and its frozen copy of what was dialled before"],
  // Compares digits in SQL. Reads nothing typed into a stored or dialled number.
  "shared/src/blacklist.ts": [1, "digit comparison for the Blacklist"],
  "services/calling-service/src/compliance/optOut.ts": [2, "digit comparison for marked leads, and the platform range built from a parsed number"],

  // Area code or time zone of an already stored number, to choose a caller number or a call window.
  "services/calling-service/src/routes/internal.ts": [1, "outbound area code on the call log"],
  "services/calling-service/src/services/vapi.ts": [1, "lead's area code, to choose a pool number"],
  "services/calling-service/src/services/numberProvisioner.ts": [1, "area code of a number to buy"],
  "services/campaign-service/src/lib/callWindow.ts": [1, "state from the area code, for the call window"],

  // Still a formatter: goes in a later task.
  "services/campaign-service/src/routes/campaigns.ts": [3, "TODO CAL-097 task 3: normalizePhone of the campaign import"],
  "frontend/src/components/csv-import.tsx": [3, "TODO CAL-097 task 8: normalizePhone before the CSV is sent"],
  "frontend/src/app/actions/demo.ts": [2, "TODO CAL-097 task 8: strips the demo number and puts +1 or +65 in front"],

  // Not phone numbers.
  "frontend/src/app/(auth)/login/2fa/page.tsx": [1, "digits of a sign-in code"],
  "services/platform-service/src/risk/signupRisk.ts": [1, "digits in an email address"],
  "shared/src/observability/redact.ts": [1, "finds numbers in log text to hide them"],
};

describe("phone formatters", () => {
  it.each([
    'let p = raw.replace(/[^0-9+]/g, "");',
    "const digits = phone.replace(/\\D/g, '');",
    "return phone.replace(/[^\\d]/g, \"\");",
    'if (p.length === 10) return "+1" + p;',
    "const e164 = `+1${digits}`;",
    'const clean = phone.replace(/[\\s()-]/g, "");',
    'const digits = (phone.match(/\\d/g) ?? []).join("");',
    "function normalizePhone(raw: string) {",
    "export const toE164 = (s: string) => s;",
  ])("is found: %s", (line) => {
    expect(formatterLines(line)).toHaveLength(1);
  });

  it.each([
    "const parsed = parsePhone(req.body.phone);",
    'const slug = name.replace(/[^a-z0-9-]+/gi, "_");'.replace("0-9", "x-z"),
    "const words = text.split(/\\s+/);",
    "const SPECIAL_RE = /[^A-Za-z0-9]/;",
    "// the old code did raw.replace(/[^0-9+]/g, '')",
    "const phoneNumberId = number.vapiPhoneNumberId;",
  ])("is not found: %s", (line) => {
    expect(formatterLines(line)).toEqual([]);
  });

  it("reads the service, bundle, shared and frontend sources", () => {
    const files = FOLDERS.flatMap(sources).map((path) => relative(ROOT, path));
    for (const file of Object.keys(ALLOWED)) expect(files).toContain(file);
    expect(files.length).toBeGreaterThan(200);
    expect(files.some((f) => f.startsWith("bundles/"))).toBe(true);
  });

  it("are only the ones listed here", () => {
    const found: Record<string, string[]> = {};
    for (const path of FOLDERS.flatMap(sources)) {
      const lines = formatterLines(readFileSync(path, "utf8"));
      if (lines.length) found[relative(ROOT, path)] = lines;
    }
    // A new one: use `parsePhone` from @callora/shared instead.
    const unexpected = Object.entries(found)
      .filter(([file, lines]) => lines.length > (ALLOWED[file]?.[0] ?? 0))
      .map(([file, lines]) => ({ file, lines }));
    expect(unexpected).toEqual([]);
    // Gone, or fewer: update the list, so that it can't come back unseen.
    const stale = Object.entries(ALLOWED)
      .filter(([file, [count]]) => (found[file]?.length ?? 0) < count)
      .map(([file, [count]]) => `${file}: listed ${count}, found ${found[file]?.length ?? 0}`);
    expect(stale).toEqual([]);
  });
});

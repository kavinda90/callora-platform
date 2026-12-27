/**
 * CAL-232 — what a call costs Callora is shown to no customer. Customer answers and
 * the data export name the columns of a call they return.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { CALL_COST_FIELDS, CUSTOMER_CALL_FIELDS } from "../shared/src/calls";

const ROOT = resolve(__dirname, "..");
const read = (file: string) => readFileSync(resolve(ROOT, file), "utf8");
const list = (...globs: string[]) =>
  execFileSync("git", ["ls-files", ...globs], { cwd: ROOT, encoding: "utf8" })
    .split("\n")
    .filter((f) => f && !f.includes("__tests__"));

/** Answers for customers. Platform-service is for operators; internal routes are for services. */
const CUSTOMER_FILES = [
  ...list("services/*/src/routes/*.ts").filter((f) => !f.includes("platform-service") && !f.endsWith("/internal.ts")),
  "services/crm-service/src/services/orgExport.ts",
];

/** Reads of call rows that don't name their columns. */
function wholeCalls(source: string): string[] {
  const found: string[] = [];
  for (const m of source.matchAll(/callLog\.find\w+\(|\bcalls: *(?=[{t])/g)) {
    let end = m.index + m[0].length;
    let depth = m[0].endsWith("(") ? 1 : 0;
    do {
      if ("({[".includes(source[end])) depth++;
      if (")}]".includes(source[end])) depth--;
      end++;
    } while (depth > 0 && end < source.length);
    const body = source.slice(m.index, m[0].endsWith("(") ? end : Math.max(end, m.index + 12));
    // `calls: { some: ... }` is a filter.
    if (!/\bselect:/.test(body) && !/^calls: *\{ *(some|none|every)\b/.test(body)) found.push(body.slice(0, 60));
  }
  return found;
}

describe("what a call costs Callora", () => {
  it("every column of CallLog is either for customers or not", () => {
    const model = /^model CallLog \{\n([\s\S]*?)^\}/m.exec(read("shared/src/prisma/schema.prisma"))![1];
    const columns = [...model.matchAll(/^ {2}(\w+) +(String|Int|Float|Json|DateTime|Boolean)\b/gm)].map((m) => m[1]);
    expect(columns.length).toBeGreaterThan(10);
    expect([...Object.keys(CUSTOMER_CALL_FIELDS), ...CALL_COST_FIELDS].sort()).toEqual(columns.sort());
  });

  it("the check finds reads that don't name their columns", () => {
    expect(wholeCalls('include: { calls: true }')).toHaveLength(1);
    expect(wholeCalls('calls: { orderBy: { createdAt: "desc" } }')).toHaveLength(1);
    expect(wholeCalls("await prisma.callLog.findMany({ where: { id }, take: 5 })")).toHaveLength(1);
    expect(wholeCalls("calls: { select: X }; prisma.callLog.findFirst({ where: f(id), select: X }); calls: { some: { id } }")).toEqual([]);
  });

  it("no customer answer reads whole call rows or a cost column", () => {
    expect(CUSTOMER_FILES.length).toBeGreaterThan(30);
    const cost = new RegExp(`\\b(${CALL_COST_FIELDS.join("|")}): *true|\\.(${CALL_COST_FIELDS.join("|")})\\b|"(${CALL_COST_FIELDS.join("|")})"`);
    const found = CUSTOMER_FILES.flatMap((f) => {
      const source = read(f);
      return [...wholeCalls(source), ...(cost.exec(source)?.slice(0, 1) ?? [])].map((what) => `${f}: ${what}`);
    });
    expect(found).toEqual([]);
  });

  it("no customer page shows one", () => {
    const pages = list("frontend/src/*.ts", "frontend/src/*.tsx").filter((f) => !f.includes("app/admin/") && !f.includes("actions/admin"));
    expect(pages.length).toBeGreaterThan(100);
    const shown = /\b(totalCost|costBreakdown|vapiCostCents|perQualifiedLead)\b|\.cost\b/;
    expect(pages.filter((f) => shown.test(read(f)))).toEqual([]);
  });
});

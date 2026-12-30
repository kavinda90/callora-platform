/**
 * CAL-232 — what a call costs Callora is shown to no customer. Customer answers and
 * the data export name the columns of a call they return.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { CALL_COST_FIELDS, CUSTOMER_CALL_FIELDS, customerCall } from "../shared/src/calls";

const ROOT = resolve(__dirname, "..");
const read = (file: string) => readFileSync(resolve(ROOT, file), "utf8");
const list = (...globs: string[]) =>
  execFileSync("git", ["ls-files", ...globs], { cwd: ROOT, encoding: "utf8" })
    .split("\n")
    .filter((f) => f && !f.includes("__tests__"));

const SOURCES = list("services/*/src/*.ts").filter((f) => !f.includes("platform-service"));
/** Answers for customers. Platform-service is for operators; internal routes are for services. */
const CUSTOMER_FILES = [
  ...SOURCES.filter((f) => f.includes("/src/routes/") && !f.endsWith("/internal.ts")),
  "services/crm-service/src/services/orgExport.ts",
];

/** Everywhere else, whole call rows are read only here, and none of these goes to a customer. */
const INTERNAL_READS: Record<string, number> = {
  "services/calling-service/src/routes/internal.ts": 1,
  "services/calling-service/src/services/callClaim.ts": 2,
  "services/calling-service/src/services/callResult.ts": 3,
  "services/calling-service/src/services/callTools.ts": 1,
  "services/calling-service/src/services/transcriptRag.ts": 2,
  "services/calling-service/src/services/vapi.ts": 2,
  "services/campaign-service/src/workers/callCompletedWorker.ts": 2,
  "services/campaign-service/src/workers/campaignWorker.ts": 1,
  "services/campaign-service/src/workers/costRollupWorker.ts": 1,
  "services/campaign-service/src/workers/tenantMarginWorker.ts": 1,
  "services/crm-service/src/services/ghlSync.ts": 1,
  "services/lead-service/src/routes/internal.ts": 1,
};

/** The source of the bracket that opens at `start`. */
function bracket(source: string, start: number): string {
  let depth = 0;
  for (let i = start; i < source.length; i++) {
    if ("({[".includes(source[i])) depth++;
    if (")}]".includes(source[i]) && --depth === 0) return source.slice(start, i + 1);
  }
  return source.slice(start);
}

/** The keys of an object's own level: `{ a: { b } }` has only `a`. */
function ownKeys(object: string): string[] {
  let depth = 0;
  let own = "";
  for (const c of object) {
    if (")}]".includes(c)) depth--;
    if (depth === 1) own += c;
    if ("({[".includes(c)) depth++;
  }
  return [...own.matchAll(/(\w+)\s*(?=[:,}]|$)/g)].map((m) => m[1]);
}

/** Reads and writes that answer with whole rows of calls, or of other tables that hold costs. */
function wholeRows(source: string): string[] {
  const code = source.replace(/\/\*[\s\S]*?\*\/|(^|\s)\/\/.*$/gm, " ");
  const found: string[] = [];
  const query = /\b(callLog|usageRecord|campaignCostRollup|tenantMarginSnapshot)\.(find\w+|update|create|upsert|delete)\(\s*/g;
  for (const m of code.matchAll(query)) {
    const args = code[m.index + m[0].length] === "{" ? bracket(code, m.index + m[0].length) : "{}";
    if (!ownKeys(args).includes("select")) found.push(m[0].trim());
  }
  for (const m of code.matchAll(/\bcalls: *(?=[{t])/g)) {
    const start = m.index + m[0].length;
    const keys = code[start] === "{" ? ownKeys(bracket(code, start)) : [];
    // `calls: { some: ... }` is a filter.
    if (!keys.some((k) => ["select", "some", "none", "every"].includes(k))) found.push("calls:");
  }
  return found;
}

describe("our own note in the summary of an outreach call (CAL-280)", () => {
  it("isn't given to a customer; a real summary is", () => {
    const call = { id: "c", summary: "__outreach_recipient__:r1\nprompt: the script" };
    expect(customerCall(call)).toEqual({ id: "c", summary: null });
    for (const summary of ["They want a demo.", "", null]) expect(customerCall({ id: "c", summary })).toEqual({ id: "c", summary });
  });

  /** How often a file reads a call's summary, and how often it takes our note out. */
  const reads = (source: string): [number, number] => {
    const code = source.replace(/^import[\s\S]*?;$/gm, "");
    const named = code.match(/\b(callLog\.find\w+\(|calls: \{)[^;]*?\bsummary: true/g) ?? [];
    return [named.length + (code.match(/\bCUSTOMER_CALL_FIELDS\b/g) ?? []).length, (code.match(/\bcustomerCall\b/g) ?? []).length];
  };

  it("every read of a call's summary for a customer takes it out", () => {
    // `ghlSync.ts` reads the whole row: ghlCallNote.test.ts. A demo call is never an outreach call.
    const files = [...CUSTOMER_FILES, "services/calling-service/src/services/aiOptOuts.ts"].filter((f) => !f.endsWith("calling-service/src/routes/demo.ts"));
    const found = files.map((file) => ({ file, reads: reads(read(file)) })).filter(({ reads: [n] }) => n > 0);
    expect(found.length).toBeGreaterThan(5);
    expect(found.filter(({ reads: [n, cleaned] }) => cleaned < n)).toEqual([]);
  });

  it.each([
    ["a second read", "f({ select: CUSTOMER_CALL_FIELDS }).map(customerCall); g({ select: CUSTOMER_CALL_FIELDS });"],
    ["a relation", "x.find({ include: { calls: { select: { id: true, summary: true } } } });"],
    ["named columns", "prisma.callLog.findFirst({ where: { id }, select: { summary: true } });"],
  ])("the check finds %s", (_what, source) => {
    const [n, cleaned] = reads(source);
    expect(cleaned).toBeLessThan(n);
  });
});

describe("what a call costs Callora", () => {
  it("every column of CallLog is either for customers or not", () => {
    const model = /^model CallLog \{\n([\s\S]*?)^\}/m.exec(read("shared/src/prisma/schema.prisma"))![1];
    const columns = [...model.matchAll(/^ {2}(\w+) +(String|Int|Float|Json|DateTime|Boolean)\b/gm)].map((m) => m[1]);
    expect(columns.length).toBeGreaterThan(10);
    expect([...Object.keys(CUSTOMER_CALL_FIELDS), ...CALL_COST_FIELDS].sort()).toEqual(columns.sort());
  });

  it.each([
    "include: { calls: true }",
    'calls: { orderBy: { createdAt: "desc" } }',
    "prisma.callLog.findMany({ where: { id }, take: 5 })",
    "prisma.callLog.findMany({ include: { lead: { select: { name: true } } } })",
    "prisma.callLog.update({ where: { id }, data })",
    "prisma.usageRecord.findMany({ where: { organizationId } })",
    "prisma.callLog.findFirst(args)",
  ])("the check finds %s", (source) => {
    expect(wholeRows(source)).toHaveLength(1);
  });

  it("the check accepts named columns and filters", () => {
    expect(
      wholeRows("calls: { select: X }; prisma.callLog.findFirst({ where: f(id), select: { id: true } }); calls: { some: { id } }"),
    ).toEqual([]);
  });

  it("no customer answer reads whole rows or a cost column", () => {
    expect(CUSTOMER_FILES.length).toBeGreaterThan(30);
    const names = [...CALL_COST_FIELDS, "vapiSpendCents", "aiTokens", "numberRentalCents", "grossMarginCents"].join("|");
    const cost = new RegExp(`\\b(${names}): *true|\\.(${names})\\b|"(${names})"|"CallLog"[^;]*\\*|SELECT \\*`);
    const found = CUSTOMER_FILES.flatMap((f) => {
      const source = read(f);
      return [...wholeRows(source), ...(cost.exec(source)?.slice(0, 1) ?? [])].map((what) => `${f}: ${what}`);
    });
    expect(found).toEqual([]);
  });

  it("whole rows are read elsewhere only where we know of it", () => {
    const found: Record<string, number> = {};
    for (const f of SOURCES) {
      const n = CUSTOMER_FILES.includes(f) ? 0 : wholeRows(read(f)).length;
      if (n) found[f] = n;
    }
    expect(found).toEqual(INTERNAL_READS);
  });

  it("no customer page shows one", () => {
    const pages = list("frontend/src/*.ts", "frontend/src/*.tsx").filter((f) => !f.includes("app/admin/") && !f.includes("actions/admin"));
    expect(pages.length).toBeGreaterThan(100);
    const shown = /\b(totalCost|costBreakdown|vapiCostCents|perQualifiedLead)\b|\.cost\b/;
    expect(pages.filter((f) => shown.test(read(f)))).toEqual([]);
  });
});

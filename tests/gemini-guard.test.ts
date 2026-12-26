/**
 * CAL-174 — guard: every Gemini request is checked first and counted after.
 *
 * Reads the syntax tree. In the function that makes a request, a budget's
 * `next()` must come earlier and its `record()` must exist. A budget is told by
 * its name, which ends in "budget". Not seen: a request reached through a
 * variable, or a `next()` in a branch that doesn't run.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const ROOT = resolve(__dirname, "..");

const REQUESTS = new Set([
  "generateContent",
  "generateContentStream",
  "embedContent",
  "batchEmbedContents",
  "sendMessage",
  "sendMessageStream",
]);
const LIBRARY = /^(@google\/generative-ai|@google\/genai|@google-ai\/|@google-cloud\/(vertexai|aiplatform)|@langchain\/google|@ai-sdk\/google)/;
const HOST = "generativelanguage.googleapis.com";

/** The function a node belongs to: the nearest with a name, else the outermost. */
function owner(node: ts.Node): { name: string; scope: ts.Node } {
  let outermost: ts.Node | undefined;
  for (let n: ts.Node | undefined = node.parent; n; n = n.parent) {
    if (!ts.isFunctionLike(n)) continue;
    outermost = n;
    let name: string | undefined;
    if (ts.isFunctionDeclaration(n)) name = n.name?.text;
    else if (ts.isConstructorDeclaration(n)) name = `${n.parent.name?.text}.constructor`;
    else if (ts.isMethodDeclaration(n)) {
      const holder = ts.isClassLike(n.parent) ? `${n.parent.name?.text}.` : "";
      name = holder + n.name.getText();
    } else if (ts.isVariableDeclaration(n.parent) || ts.isPropertyAssignment(n.parent) || ts.isPropertyDeclaration(n.parent)) {
      name = n.parent.name.getText();
    }
    if (name) return { name, scope: n };
  }
  return outermost
    ? { name: "<anonymous>", scope: outermost }
    : { name: "<module>", scope: node.getSourceFile() };
}

/** Is there a `<…budget>.<method>()` in `scope` that passes `test`? */
function budgetCall(scope: ts.Node, method: string, test: (call: ts.CallExpression) => boolean): boolean {
  const walk = (n: ts.Node): boolean => {
    if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && n.expression.name.text === method) {
      const receiver = n.expression.expression.getText().replace(/[!?]+$/, "");
      if (/budget$/i.test(receiver) && test(n)) return true;
    }
    return ts.forEachChild(n, (child) => walk(child) || undefined) === true;
  };
  return walk(scope);
}

/** Runs before `request` whenever the functions around it do. */
function comesBefore(call: ts.Node, request: ts.Node, scope: ts.Node): boolean {
  if (call.end > request.getStart()) return false;
  for (let n = call.parent; n !== scope; n = n.parent) {
    // In a callback that the request isn't part of, it may never run.
    if (ts.isFunctionLike(n) && !(n.pos <= request.pos && request.end <= n.end)) return false;
  }
  return true;
}

function inspectSource(source: string, path = "f.ts"): { unchecked: string[]; imports: boolean } {
  const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true);
  const unchecked: string[] = [];
  let imports = false;

  const request = (node: ts.Node, what: string) => {
    const { name, scope } = owner(node);
    const checked =
      name !== "<module>" &&
      budgetCall(scope, "next", (call) => comesBefore(call, node, scope)) &&
      budgetCall(scope, "record", () => true);
    if (!checked) unchecked.push(`${name} ${what}`);
  };

  const visit = (node: ts.Node): void => {
    if (ts.isPropertyAccessExpression(node) && REQUESTS.has(node.name.text)) request(node, node.name.text);
    if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)) {
      const key = node.argumentExpression.text;
      if (REQUESTS.has(key)) request(node, key);
    }
    if (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent)) {
      const key = (node.propertyName ?? node.name).getText();
      if (REQUESTS.has(key)) request(node, key);
    }
    if ((ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node)) && node.text.includes(HOST)) {
      request(node, HOST);
    }

    let module: ts.Node | undefined;
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) module = node.moduleSpecifier;
    else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) module = node.argument.literal;
    else if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword || node.expression.getText() === "require")
    ) module = node.arguments[0];
    if (module && ts.isStringLiteralLike(module) && LIBRARY.test(module.text)) imports = true;

    ts.forEachChild(node, visit);
  };
  visit(file);
  return { unchecked, imports };
}

/** Requests without the check today. A later part of CAL-174 takes its own off. */
const GAPS: string[] = [
  "services/calling-service/src/services/promptShadow.ts: evalOne generateContent",
  "services/calling-service/src/services/transcriptRag.ts: embedOne embedContent",
  "services/campaign-service/src/lib/validateApiKeys.ts: validateGeminiKey generativelanguage.googleapis.com",
  "services/campaign-service/src/services/callScorecard.ts: scoreOne generateContent",
  "services/campaign-service/src/services/coachingAnalyzer.ts: generateInsights generateContent",
  "services/lead-service/src/lib/validateApiKeys.ts: validateGeminiKey generativelanguage.googleapis.com",
  // Checked by lib/geminiGate.ts until part 4.
  "services/lead-service/src/services/gemini.ts: callGemini generateContent",
  "services/lead-service/src/services/leadScorer.ts: scoreLead generateContent",
  "services/notification-service/src/lib/coldEmailAi.ts: generateOpener generateContent",
  "services/notification-service/src/lib/coldEmailAi.ts: classifyReply generateContent",
];

/** Files that may import a Google AI library. A new one needs a reason to be here. */
const LIBRARY_FILES: string[] = [
  "services/calling-service/src/services/promptShadow.ts",
  "services/calling-service/src/services/transcriptRag.ts",
  "services/campaign-service/src/services/callScorecard.ts",
  "services/campaign-service/src/services/coachingAnalyzer.ts",
  "services/lead-service/src/services/gemini.ts",
  "services/lead-service/src/services/leadScorer.ts",
  "services/notification-service/src/lib/coldEmailAi.ts",
];

describe("the check", () => {
  const unchecked = (source: string) => inspectSource(source).unchecked;

  it.each([
    ["no check", "async function f(m) { await m.generateContent(p); }", "f generateContent"],
    ["no record", "async function f(budget, m) { await budget.next(); await m.generateContent(p); }", "f generateContent"],
    ["no next", "async function f(budget, m) { await m.embedContent(p); await budget.record(1); }", "f embedContent"],
    ["next after it", "async function f(budget, m) { await m.sendMessage(p); await budget.next(); await budget.record(1); }", "f sendMessage"],
    ["next in another function", "async function g(budget) { await budget.next(); budget.record(1); } async function f(m) { m.generateContentStream(p); }", "f generateContentStream"],
    ["next in a callback beside it", "async function f(budget, m) { const g = () => budget.next(); await m.batchEmbedContents(p); budget.record(1); }", "f batchEmbedContents"],
    ["an iterator's next", "async function f(it, m) { it.next(); await m.generateContent(p); it.record(1); }", "f generateContent"],
    ["a callback in an unchecked function", "const f = async (m) => wrap(() => m.sendMessageStream(p));", "f sendMessageStream"],
    ["a method", "class A { async f() { await this.m.generateContent(p); } }", "A.f generateContent"],
    ["a route handler", 'router.post("/x", async (req, res) => { await m.generateContent(p); });', "<anonymous> generateContent"],
    ["the module itself", "await m.generateContent(p);", "<module> generateContent"],
    ["element access", 'function f(m) { m["generateContent"](p); }', "f generateContent"],
    ["a destructured method", "function f(m) { const { embedContent } = m; }", "f embedContent"],
    ["a REST address", "function f(k) { return fetch(`https://generativelanguage.googleapis.com/v1?key=${k}`); }", "f generativelanguage.googleapis.com"],
  ])("finds %s", (_form, source, found) => {
    expect(unchecked(source)).toEqual([found]);
  });

  it.each([
    "async function f(budget, m) { await budget.next(); const r = await m.generateContent(p); await budget.record(1); }",
    "async function f(budget, m) { for (const p of ps) { await budget.next(); await wrap(() => m.embedContent(p)); await budget.record(1); } }",
    "async function f(m) { await this.budget!.next(); try { await m.generateContent(p); } finally { await this.budget.record(1); } }",
    "async function f(geminiBudget, m) { await geminiBudget?.next(); await m.generateContent(p); await geminiBudget?.record(1); }",
  ])("accepts %s", (source) => {
    expect(unchecked(source)).toEqual([]);
  });

  it.each([
    'import { GoogleGenerativeAI } from "@google/generative-ai";',
    'import type { Part } from "@google/genai";',
    'export * from "@google-cloud/vertexai";',
    'const g = require("@google/generative-ai");',
    'async function f() { await import("@google/generative-ai"); }',
    'let m: import("@google/generative-ai").GenerativeModel;',
  ])("sees the library in %s", (source) => {
    expect(inspectSource(source).imports).toBe(true);
  });
});

describe("the code", () => {
  const files = execFileSync(
    "git",
    ["ls-files", "--cached", "--others", "--exclude-standard", "services", "bundles", "shared", "frontend/src"],
    { cwd: ROOT, encoding: "utf8" },
  )
    .split("\n")
    .filter(
      (f) =>
        /\.(ts|tsx|js|jsx|mjs|cjs)$/.test(f) &&
        !/__tests__|\.test\.|\.d\.ts$|shared\/src\/prisma\/generated\/|\/(dist|node_modules)\//.test(f) &&
        existsSync(resolve(ROOT, f)),
    );
  const found = files.map((f) => ({ f, ...inspectSource(readFileSync(resolve(ROOT, f), "utf8"), f) }));

  it("reads the services, bundles, shared and frontend", () => {
    for (const dir of ["services/", "bundles/", "shared/src/", "frontend/src/"]) {
      expect(files.some((f) => f.startsWith(dir))).toBe(true);
    }
  });

  it("has no Gemini request without the check, beyond the known gaps", () => {
    // A gap that is closed must leave the list.
    expect(found.flatMap(({ f, unchecked }) => unchecked.map((u) => `${f}: ${u}`)).sort()).toEqual([...GAPS].sort());
  });

  it("imports a Google AI library only where it is listed", () => {
    expect(found.filter((x) => x.imports).map((x) => x.f).sort()).toEqual([...LIBRARY_FILES].sort());
  });
});

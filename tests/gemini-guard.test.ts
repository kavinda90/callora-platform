/**
 * CAL-174 — guard: every Gemini request is checked first and counted after.
 *
 * Reads the syntax tree. Each request needs its own awaited `next()` of a budget
 * earlier in the same loop or function, and a `record()` in the function around
 * it. A budget is told by its name, which ends in "budget". Not seen: a request
 * reached through a variable, or a `next()` in a branch that doesn't run.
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
  "generateImages",
  "embedContent",
  "batchEmbedContents",
  "sendMessage",
  "sendMessageStream",
]);
const LIBRARY = /^(@google\/generative-ai|@google\/genai|@google-ai\/|@google-cloud\/(vertexai|aiplatform)|@langchain\/google|@ai-sdk\/google)/;
const HOSTS = ["generativelanguage.googleapis.com", "aiplatform.googleapis.com"];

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

/** The `<…budget>.<method>()` calls in `scope`. */
function budgetCalls(scope: ts.Node, method: string): ts.CallExpression[] {
  const calls: ts.CallExpression[] = [];
  const walk = (n: ts.Node): void => {
    if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && n.expression.name.text === method) {
      if (/budget$/i.test(n.expression.expression.getText().replace(/[!?]+$/, ""))) calls.push(n);
    }
    ts.forEachChild(n, walk);
  };
  walk(scope);
  return calls;
}

/** The nearest function or loop around a node: what runs once per turn. */
function turn(node: ts.Node): ts.Node {
  let n = node.parent;
  while (!ts.isFunctionLike(n) && !ts.isIterationStatement(n, false) && !ts.isSourceFile(n)) n = n.parent;
  return n;
}

/** As `turn`, but through a callback that our own wrappers run once. */
function requestTurn(node: ts.Node): ts.Node {
  const n = turn(node);
  const once = ts.isCallExpression(n.parent) && /^(timeVendorCall|\w*[bB]reaker\.exec)$/.test(n.parent.expression.getText());
  return once ? requestTurn(n) : n;
}

/** In different branches of one `if` or `? :`, so only one of them runs. */
function exclusive(a: ts.Node, b: ts.Node): boolean {
  for (let n = a.parent; n; n = n.parent) {
    const branches = ts.isIfStatement(n)
      ? [n.thenStatement, n.elseStatement]
      : ts.isConditionalExpression(n) ? [n.whenTrue, n.whenFalse] : [];
    const [yes, no] = branches;
    if (yes && no && ((contains(yes, a) && contains(no, b)) || (contains(no, a) && contains(yes, b)))) return true;
  }
  return false;
}

/** The block's last statement returns or throws. */
function leaves(block: ts.Block): boolean {
  const last = block.statements.at(-1);
  return !!last && (ts.isReturnStatement(last) || ts.isThrowStatement(last));
}

const contains = (outer: ts.Node, inner: ts.Node) => outer.pos <= inner.pos && inner.end <= outer.end;

/**
 * Awaited in the request's own turn, before it, and stopping it when it throws.
 * Not inside a wrapper: a refusal there would count as a failure of Gemini, and
 * could close the breaker for every customer.
 */
function guards(next: ts.CallExpression, request: ts.Node): boolean {
  if (!ts.isAwaitExpression(next.parent) || turn(next) !== requestTurn(request)) return false;
  if (next.end > request.getStart()) return false;
  for (let n: ts.Node = next; n !== turn(next); n = n.parent) {
    if (!ts.isTryStatement(n) || !n.catchClause || !contains(n.tryBlock, next) || contains(n.tryBlock, request)) continue;
    if (!leaves(n.catchClause.block)) return false;
  }
  return true;
}

function inspectSource(source: string, path = "f.ts"): { unchecked: string[]; imports: boolean } {
  const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true);
  const unchecked: string[] = [];
  const earlier: ts.Node[] = [];
  let imports = false;

  const request = (node: ts.Node, what: string) => {
    const { name, scope } = owner(node);
    const checked =
      name !== "<module>" &&
      // One `next()` for each request of the turn so far.
      budgetCalls(scope, "next").filter((next) => guards(next, node)).length >
        earlier.filter((other) => requestTurn(other) === requestTurn(node) && !exclusive(other, node)).length &&
      budgetCalls(scope, "record").length > 0;
    earlier.push(node);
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
    if (ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node)) {
      const host = HOSTS.find((h) => node.text.includes(h));
      if (host) request(node, host);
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
  "services/lead-service/src/lib/validateApiKeys.ts: validateGeminiKey generativelanguage.googleapis.com",
  // Checked by lib/geminiGate.ts until part 4.
  "services/lead-service/src/services/gemini.ts: callGemini generateContent",
  "services/lead-service/src/services/leadScorer.ts: scoreLead generateContent",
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
    ["one next before a loop", "async function f(budget, m) { await budget.next(); for (const p of ps) { await m.embedContent(p); await budget.record(1); } }", "f embedContent"],
    ["one next for two requests", "async function f(budget, m) { await budget.next(); await m.embedContent(p); await m.generateContent(p); await budget.record(1); }", "f generateContent"],
    ["one next around a retry", "async function f(budget, m) { await budget.next(); await retry(() => m.embedContent(p)); await budget.record(1); }", "f embedContent"],
    ["next not awaited", "async function f(budget, m) { budget.next(); await m.embedContent(p); await budget.record(1); }", "f embedContent"],
    ["next's error dropped", "async function f(budget, m) { await budget.next().catch(() => {}); await m.embedContent(p); await budget.record(1); }", "f embedContent"],
    ["next's error caught", "async function f(budget, m) { try { await budget.next(); } catch {} await m.embedContent(p); await budget.record(1); }", "f embedContent"],
    ["next in the breaker", "async function f(budget, m) { await geminiBreaker.exec(async () => { await budget.next(); return m.embedContent(p); }); await budget.record(1); }", "f embedContent"],
    ["a catch that goes on in one case", "async function f(budget, m) { try { await budget.next(); } catch (e) { if (e) return; } await m.embedContent(p); await budget.record(1); }", "f embedContent"],
    ["images", "async function f(m) { await m.generateImages(p); }", "f generateImages"],
    ["the Vertex address", "function f() { return fetch(`https://us-aiplatform.googleapis.com/v1`); }", "f aiplatform.googleapis.com"],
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
    "async function f(budget, m) { for (const p of ps) { await budget.next(); await m.embedContent(p); await budget.record(1); } }",
    "async function f(budget, m) { await retry(async () => { await budget.next(); await m.embedContent(p); await budget.record(1); }); }",
    'async function f(budget, m) { await budget.next(); await geminiBreaker.exec(() => timeVendorCall("gemini", "x", () => m.generateContent(p))); await budget.record(1); }',
    "async function f(budget, m) { await budget.next(); if (a) { await m.generateContent(p); } else { await m.embedContent(p); } await budget.record(1); }",
    "async function f(budget, m) { try { await budget.next(); } catch { return null; } await m.generateContent(p); await budget.record(1); }",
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

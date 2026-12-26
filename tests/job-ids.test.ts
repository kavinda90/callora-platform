/**
 * CAL-037 — guard: no job id contains ":".
 *
 * BullMQ rejects such an id unless it has exactly three parts, so the job is never
 * queued, and announces that the next major version rejects them all. The sources are
 * read, so a new queue is covered without editing this file.
 */
import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "typescript";
import { ROOT, sourceFiles } from "./_helpers/crash-guard";
import { acceptedByBullMQ } from "./_helpers/bullmq-accepts";

/** Ids of repeating jobs, which BullMQ doesn't check. Renamed, the old schedule would run beside the new one. */
const FOR_GOOD = [
  "services/calling-service/src/workers/numbersWorker.ts rotate-pool:weekly",
  "services/calling-service/src/workers/numbersWorker.ts reputation-scan:daily",
];

/** Known, and fixed by a later part of CAL-037, which has to take them off this list. */
const CAL_037 = [
  "services/calling-service/src/routes/internal.ts provision:${}",
  "services/calling-service/src/routes/internal.ts release:${}:${}",
  "services/calling-service/src/routes/internal.ts rotate-one:${}:${}",
  "services/calling-service/src/routes/webhook.ts callCompleted:${}",
  "services/calling-service/src/workers/numbersWorker.ts rotate-one:${}:${}",
  "services/crm-service/src/routes/webhooks.ts delivery:${}",
  "services/crm-service/src/routes/webhooks.ts delivery:${}",
  "services/notification-service/src/lib/webhookEmit.ts delivery:${}",
];

/** Off today. A new id is only safe together with the claims of CAL-169. */
const CAL_169 = [
  "services/notification-service/src/routes/emailMarketing.ts dispatch:${}",
  "services/notification-service/src/routes/emailMarketing.ts dispatch:${}",
  "services/notification-service/src/routes/emailMarketing.ts dispatch:${}:resume:${}",
  "services/notification-service/src/routes/emailMarketing.ts tick:${}",
  "services/notification-service/src/workers/coldSequenceTickWorker.ts cold-send:${}:${}",
  "services/notification-service/src/workers/emailAutomationWorker.ts tick:${}:${}",
  "services/notification-service/src/workers/emailAutomationWorker.ts tick:${}:${}",
  "services/notification-service/src/workers/emailAutomationWorker.ts tick:${}:${}:${}",
  "services/notification-service/src/workers/emailCampaignWorker.ts dispatch:${}:${}",
];

function walk(node: ts.Node, visit: (n: ts.Node) => void): void {
  visit(node);
  ts.forEachChild(node, (child) => walk(child, visit));
}

/**
 * The ids in a source that have ":" in their fixed text. Not seen: an id imported
 * from another file, and a value that has a ":" itself (a pool organisation's id).
 */
function idsWithColon(text: string): string[] {
  const tree = ts.createSourceFile("source.ts", text, ts.ScriptTarget.Latest, true);
  const variables = new Map<string, ts.Expression[]>();
  const add = (name: string, value: ts.Expression) => variables.set(name, [...(variables.get(name) ?? []), value]);
  const returned = (name: string, body: ts.ConciseBody) => {
    if (!ts.isBlock(body)) return add(`${name}()`, body);
    walk(body, (n) => {
      if (ts.isReturnStatement(n) && n.expression) add(`${name}()`, n.expression);
    });
  };
  walk(tree, (n) => {
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer) {
      add(n.name.text, n.initializer);
      if (ts.isArrowFunction(n.initializer) || ts.isFunctionExpression(n.initializer)) returned(n.name.text, n.initializer.body);
    }
    if (ts.isFunctionDeclaration(n) && n.name && n.body) returned(n.name.text, n.body);
    if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(n.left)) {
      add(n.left.text, n.right);
    }
  });

  const texts = (node: ts.Expression, seen: string[] = []): string[] => {
    if (ts.isStringLiteralLike(node)) return [node.text];
    if (ts.isTemplateExpression(node)) {
      const inner = node.templateSpans.map((s) => texts(s.expression, seen).find((t) => t.includes(":")) ?? "${}");
      return [node.head.text + node.templateSpans.map((s, i) => inner[i] + s.literal.text).join("")];
    }
    if (ts.isIdentifier(node)) {
      if (seen.includes(node.text)) return [];
      return (variables.get(node.text) ?? []).flatMap((v) => texts(v, [...seen, node.text]));
    }
    if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isNonNullExpression(node)) return texts(node.expression, seen);
    if (ts.isConditionalExpression(node)) return [...texts(node.whenTrue, seen), ...texts(node.whenFalse, seen)];
    if (ts.isBinaryExpression(node)) return [...texts(node.left, seen), ...texts(node.right, seen)];
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      if (ts.isIdentifier(callee) && !seen.includes(`${callee.text}()`)) {
        return (variables.get(`${callee.text}()`) ?? []).flatMap((v) => texts(v, [...seen, `${callee.text}()`]));
      }
      if (ts.isPropertyAccessExpression(callee) && callee.name.text === "join") return node.arguments.flatMap((a) => texts(a, seen));
    }
    return [];
  };

  const found: string[] = [];
  const isDeduplicationId = (n: ts.ObjectLiteralElementLike) => {
    const holder = n.parent.parent;
    return (
      n.name?.getText() === "id" &&
      (ts.isPropertyAssignment(holder) || ts.isVariableDeclaration(holder)) &&
      holder.name.getText() === "deduplication"
    );
  };
  const keep = (values: string[]) => found.push(...values.filter((t) => t.includes(":")));
  walk(tree, (n) => {
    // opts.jobId = …
    if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isPropertyAccessExpression(n.left)) {
      if (n.left.name.text === "jobId") keep(texts(n.right));
    }
    if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && n.expression.name.text === "upsertJobScheduler") {
      if (n.arguments[0]) keep(texts(n.arguments[0]));
    }
    if (!ts.isPropertyAssignment(n) && !ts.isShorthandPropertyAssignment(n)) return;
    const name = n.name.getText().replace(/["']/g, "");
    if (name !== "jobId" && !isDeduplicationId(n)) return;
    keep(texts(ts.isPropertyAssignment(n) ? n.initializer : n.name));
  });
  return found;
}

function sharedFiles(dir = join(ROOT, "shared/src")): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (["__tests__", "generated", "migrations"].includes(name)) return [];
    if (statSync(path).isDirectory()) return sharedFiles(path);
    return name.endsWith(".ts") ? [path] : [];
  });
}

describe("job ids", () => {
  it("have no ':', except the ones listed here", () => {
    const found = [...sourceFiles(), ...sharedFiles()].flatMap((file) =>
      idsWithColon(readFileSync(file, "utf8")).map((id) => `${relative(ROOT, file)} ${id}`),
    );
    // Use "-" between the parts. Listed but no longer found? Take it off the list.
    expect(found.sort()).toEqual([...FOR_GOOD, ...CAL_037, ...CAL_169].sort());
  });

  it.each([
    ['q.add("x", {}, { jobId: "a:b" })', ["a:b"]],
    ["q.add('x', {}, { 'jobId': `a:${id}` })", ["a:${}"]],
    ["const jobId = `a:${id}`; q.add('x', {}, { jobId, delay })", ["a:${}"]],
    ["let key; key = `a:${id}`; q.add('x', {}, { jobId: key })", ["a:${}"]],
    ['q.add("x", {}, { jobId: "a:" + id })', ["a:"]],
    ['q.add("x", {}, { jobId: late ? "a:b" : "c" })', ["a:b"]],
    ["const p = 'a:b'; q.add('x', {}, { jobId: `${p}-${id}` })", ["a:b-${}"]],
    ["q.add('x', {}, { deduplication: { id: `a:${id}` } })", ["a:${}"]],
    ["const f = (id) => `a:${id}`; q.add('x', {}, { jobId: f(id) })", ["a:${}"]],
    ["function f(id) { return `a:${id}`; } q.add('x', {}, { jobId: f(id) })", ["a:${}"]],
    ["q.add('x', {}, { jobId: ['a', id].join(':') })", [":"]],
    ["opts.jobId = `a:${id}`", ["a:${}"]],
    ["const deduplication = { id: `a:${id}` }; q.add('x', {}, { deduplication })", ["a:${}"]],
    ["q.upsertJobScheduler(`a:${id}`, { every: 1 })", ["a:${}"]],
    ["q.add('x', {}, { jobId: `a-${id.replace(/:/g, '-')}` })", []],
    ["q.add('x', { id: 'a:b' }, { jobId: 'a-b' })", []],
  ])("the check reads %s", (source, ids) => expect(idsWithColon(source)).toEqual(ids));
});

describe("the installed BullMQ", () => {
  it.each(["a-b", "delivery-ckx1", "a:b:c", "provision-pool--415_x"])("takes %s", (jobId) => {
    expect(acceptedByBullMQ({ jobId })).toBe(true);
  });
  it.each(["a:b", "a:b:c:d", "provision:pool::415_x", "123"])("rejects %s", (jobId) => {
    expect(() => acceptedByBullMQ({ jobId })).toThrow(/Custom Id cannot/);
  });
  it("takes a deduplication id with one attempt", () => {
    expect(acceptedByBullMQ({ deduplication: { id: "provision-org-1" }, attempts: 1 })).toBe(true);
  });
});

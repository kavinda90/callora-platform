/**
 * CAL-103 — a static check of the tenant route files for two mistakes
 * (CLAUDE.md rule 1):
 *
 *   A. a Prisma query picks a row by an ID from the request without the
 *      organisation in its `where`, and nothing earlier in the handler checked
 *      that ID against the organisation;
 *   B. an ID from the request is written into a `*Id` field and nothing earlier
 *      in the handler checked it against the organisation.
 *
 * "Checked" means an earlier query whose `where` has both `organizationId` and
 * that value, or an earlier call that is passed both. A `where` that also names a
 * parent taken from a looked-up row (`listId: list.id`) passes A.
 *
 * It follows values only inside one function. It does NOT see:
 *   - IDs spread into `data` (`{ ...body }`), or passed on to a service or worker;
 *   - whether the result of a check is acted on;
 *   - queries made outside `services/<name>/src/routes/`, or raw SQL.
 * So it catches the simple forms of the mistake. It doesn't replace the
 * two-organisation tests or a review.
 */
import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "typescript";

const SERVICES = join(__dirname, "..", "services");

/** Route files whose caller is not a tenant login. */
const NOT_TENANT: Record<string, string> = {
  "auth-service/src/routes/auth.ts": "before login: rows are found by email or secret token",
  "billing-service/src/routes/internal.ts": "internal call, no tenant login",
  "calling-service/src/routes/internal.ts": "internal call, no tenant login",
  "calling-service/src/routes/webhook.ts": "signed Vapi webhook",
  "crm-service/src/routes/ghlPublic.ts": "signed GHL webhook and internal calls",
  "lead-service/src/routes/internal.ts": "internal call, no tenant login",
  "notification-service/src/routes/coldEmailAdmin.ts": "platform admin",
  "notification-service/src/routes/coldEmailInbound.ts": "signed Resend webhook",
  "notification-service/src/routes/coldEmailTracking.ts": "signed tracking links",
  "notification-service/src/routes/emailCompliance.ts": "signed unsubscribe link",
  "notification-service/src/routes/outreachInternal.ts": "internal call, no tenant login",
  "notification-service/src/routes/resendWebhook.ts": "signed Resend webhook",
  "notification-service/src/routes/send.ts": "internal call, no tenant login",
};

/** Fields named like a link that hold the vendor's ID, not one of our records. */
const VENDOR_IDS = new Set(["defaultPaymentMethodId"]);

const PRISMA_CALL = /^(prisma|rawPrisma|tx)\.\w+\.(\w+)$/;

interface Query {
  op: string;
  args: ts.ObjectLiteralExpression;
}

function findProblems(fileName: string, source: string): string[] {
  const file = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true);
  const problems: string[] = [];

  function check(fn: ts.FunctionLikeDeclaration): void {
    /** Variables that hold request data, with the expression they came from. */
    const tainted = new Map<string, string>();
    /** Earlier checks: the text of what was checked together with the organisation. */
    const checks: string[] = [];
    const constants = new Map<string, ts.Expression>();

    const unwrap = (e: ts.Expression): ts.Expression =>
      ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isNonNullExpression(e) || ts.isAwaitExpression(e)
        ? unwrap(e.expression)
        : e;

    function isTainted(node: ts.Expression): boolean {
      const e = unwrap(node);
      if (/^req\.(params|body|query)\b/.test(e.getText())) return true;
      if (ts.isIdentifier(e)) return tainted.has(e.text);
      if (ts.isPropertyAccessExpression(e) || ts.isElementAccessExpression(e)) return isTainted(e.expression);
      if (ts.isBinaryExpression(e)) return isTainted(e.left) || isTainted(e.right);
      if (ts.isConditionalExpression(e)) return isTainted(e.whenTrue) || isTainted(e.whenFalse);
      if (ts.isArrayLiteralExpression(e)) return e.elements.some((x) => ts.isSpreadElement(x) && isTainted(x.expression));
      if (ts.isNewExpression(e)) return !!e.arguments?.some(isTainted);
      if (ts.isCallExpression(e)) {
        const callee = e.expression.getText();
        if (/^(String|Number|Array\.from)$|\.(parse|safeParse)$/.test(callee)) return e.arguments.some(isTainted);
        if (ts.isPropertyAccessExpression(e.expression) && /^(trim|toLowerCase|split|map|filter|flatMap)$/.test(e.expression.name.text)) {
          return isTainted(e.expression.expression);
        }
      }
      return false;
    }

    function taint(name: ts.BindingName, from: string): void {
      if (ts.isIdentifier(name)) return void tainted.set(name.text, from);
      for (const element of name.elements) {
        if (ts.isBindingElement(element)) taint(element.name, from);
      }
    }

    const mentions = (text: string, expression: string): boolean =>
      new RegExp(`(?<![\\w.])${expression.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w])`).test(text);

    /** Was this value, or the list it came from, checked with the organisation? */
    function isChecked(value: ts.Expression): boolean {
      const e = unwrap(ts.isBinaryExpression(value) ? value.left : value);
      const candidates = [e.getText()];
      let root: ts.Expression = e;
      while (ts.isPropertyAccessExpression(root)) root = root.expression;
      let name = root.getText();
      for (let i = 0; i < 5; i++) {
        const from = tainted.get(name);
        if (!from || from === name) break;
        if (!from.startsWith("req.")) candidates.push(from);
        name = from.split(".")[0];
      }
      return checks.some((text) => candidates.some((c) => mentions(text, c)));
    }

    /** Every `key: value` in an object, however deeply nested. */
    function entries(node: ts.Node, visit: (key: string, value: ts.Expression, path: string[]) => void, path: string[] = []): void {
      if (ts.isPropertyAssignment(node)) {
        const key = node.name.getText();
        visit(key, node.initializer, path);
        return entries(node.initializer, visit, [...path, key]);
      }
      if (ts.isShorthandPropertyAssignment(node)) return visit(node.name.text, node.name, path);
      ts.forEachChild(node, (child) => entries(child, visit, path));
    }

    function property(args: ts.ObjectLiteralExpression, name: string): ts.Expression | undefined {
      for (const p of args.properties) {
        if (p.name?.getText() !== name) continue;
        const value = ts.isPropertyAssignment(p) ? p.initializer : ts.isShorthandPropertyAssignment(p) ? p.name : undefined;
        return value && ts.isIdentifier(value) ? (constants.get(value.text) ?? value) : value;
      }
      return undefined;
    }

    function inspect({ op, args }: Query): void {
      const report = (what: string) => {
        const { line } = file.getLineAndCharacterOfPosition(args.getStart());
        problems.push(`${fileName}:${line + 1} ${what}`);
      };
      const where = property(args, "where");
      const scoped = !!where && /\borganizationId\b/.test(where.getText());

      // `{ id, listId: list.id }`: the row is limited to a parent already looked up.
      const underParent =
        !!where &&
        ts.isObjectLiteralExpression(where) &&
        where.properties.some(
          (p) =>
            ts.isPropertyAssignment(p) &&
            /Id$/.test(p.name.getText()) &&
            ts.isPropertyAccessExpression(p.initializer) &&
            p.initializer.name.text === "id" &&
            !isTainted(p.initializer),
        );

      if (where && !scoped && !underParent) {
        entries(where, (key, value, path) => {
          const isId = /(^id|Id)$/.test(key) || (key === "in" && /(^id|Id)$/.test(path[path.length - 1] ?? ""));
          if (isId && isTainted(value) && !isChecked(value)) {
            report(`${op}: where.${key} = ${value.getText()} without the organisation`);
          }
        });
      }

      for (const name of ["data", "create", "update"]) {
        const data = property(args, name);
        if (!data) continue;
        entries(data, (key, value, path) => {
          if (key === "organizationId") {
            if (isTainted(value)) report(`${op}: organizationId taken from the request`);
            return;
          }
          const isLink = /Ids?$/.test(key) || (key === "id" && path.includes("connect"));
          if (isLink && !VENDOR_IDS.has(key) && isTainted(value) && !isChecked(value)) {
            report(`${op}: ${key} = ${value.getText()} saved without checking its owner`);
          }
        });
      }

      // This query is itself a check for whatever comes after it.
      if (scoped && !/^(create|createMany|upsert)$/.test(op)) checks.push(where.getText());
    }

    function walk(node: ts.Node): void {
      if (ts.isVariableDeclaration(node) && node.initializer) {
        if (ts.isIdentifier(node.name)) constants.set(node.name.text, node.initializer);
        if (isTainted(node.initializer)) taint(node.name, unwrap(node.initializer).getText());
      }
      if (ts.isForOfStatement(node) && isTainted(node.expression) && ts.isVariableDeclarationList(node.initializer)) {
        taint(node.initializer.declarations[0].name, node.expression.getText());
      }
      if (ts.isCallExpression(node)) {
        const callee = node.expression.getText().replace(/\s+/g, "");
        const match = PRISMA_CALL.exec(callee);
        const [first] = node.arguments;
        if (match && first && ts.isObjectLiteralExpression(first)) {
          // Arguments first: nested calls such as `.map` bind the values inside.
          node.arguments.forEach(walk);
          return inspect({ op: callee, args: first });
        }
        if (ts.isPropertyAccessExpression(node.expression)) {
          const target = node.expression.expression;
          const method = node.expression.name.text;
          if (/^(map|forEach|filter|flatMap)$/.test(method) && isTainted(target)) {
            const callback = node.arguments[0];
            if (callback && ts.isFunctionLike(callback)) {
              callback.parameters.forEach((p) => taint(p.name, target.getText()));
            }
          }
          if (method === "push" && ts.isIdentifier(target) && first && ts.isObjectLiteralExpression(first)) {
            entries(first, (_key, value) => {
              if (isTainted(value)) tainted.set(target.text, target.text);
            });
          }
        }
        const passed = node.arguments.map((a) => a.getText()).join(", ");
        if (!match && /\borganizationId\b/.test(passed)) checks.push(passed);
      }
      ts.forEachChild(node, walk);
    }

    if (fn.body) walk(fn.body);
  }

  function find(node: ts.Node): void {
    if (
      (ts.isArrowFunction(node) || ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node)) &&
      /^_?req$/.test(node.parameters[0]?.name.getText() ?? "")
    ) {
      return check(node);
    }
    ts.forEachChild(node, find);
  }
  find(file);
  return problems;
}

function routeFiles(): string[] {
  return readdirSync(SERVICES)
    .filter((service) => service !== "platform-service") // super-admin only
    .flatMap((service) => {
      const dir = join(SERVICES, service, "src", "routes");
      let names: string[];
      try {
        names = readdirSync(dir, { recursive: true }) as string[];
      } catch {
        return []; // the gateway has no routes folder
      }
      return names.filter((n) => n.endsWith(".ts")).map((n) => join(dir, n));
    });
}

const handler = (body: string) =>
  `router.post("/:id", async (req, res) => {
     const { organizationId } = req.user;
     ${body}
   });`;

describe("tenant writes are limited to the caller's organisation", () => {
  it("finds no problem in the tenant route files", () => {
    const files = routeFiles().filter((f) => !NOT_TENANT[relative(SERVICES, f)]);
    expect(files.length).toBeGreaterThan(20);
    const problems = files.flatMap((f) => findProblems(relative(SERVICES, f), readFileSync(f, "utf8")));
    expect(problems).toEqual([]);
  });

  it("lists no exempt file that is gone", () => {
    const present = new Set(routeFiles().map((f) => relative(SERVICES, f)));
    expect(Object.keys(NOT_TENANT).filter((f) => !present.has(f))).toEqual([]);
  });

  it.each([
    ["a row changed by ID alone", `await prisma.step.update({ where: { id: req.params.stepId }, data: {} });`],
    [
      "a parent checked, the child changed by its own ID",
      `await prisma.seq.findFirst({ where: { id: req.params.id, organizationId } });
       await prisma.step.delete({ where: { id: req.params.stepId } });`,
    ],
    ["a foreign ID saved", `const { contactId } = req.body; await prisma.deal.create({ data: { contactId, organizationId } });`],
    [
      "foreign IDs in a nested write",
      `const { listIds } = req.body;
       await prisma.campaign.update({ where: { id: "x" }, data: { lists: { create: listIds.map((listId) => ({ listId })) } } });`,
    ],
    [
      "foreign IDs saved in a loop",
      `const items = [];
       for (const r of req.body.rows) items.push({ leadId: r.leadId });
       for (const item of items) await prisma.recipient.create({ data: { leadId: item.leadId, organizationId } });`,
    ],
    ["the organisation taken from the body", `await prisma.deal.create({ data: { organizationId: req.body.organizationId } });`],
  ])("reports %s", (_name, body) => {
    expect(findProblems("x.ts", handler(body))).toHaveLength(1);
  });

  it.each([
    ["the organisation in the where", `await prisma.deal.updateMany({ where: { id: req.params.id, organizationId }, data: {} });`],
    [
      "a scoped lookup, then a write by the same ID",
      `const found = await prisma.deal.findFirst({ where: { id: req.params.id, organizationId } });
       await prisma.deal.update({ where: { id: req.params.id }, data: {} });`,
    ],
    [
      "a checking helper",
      `const { contactId } = req.body;
       if (!(await owns(organizationId, { contactId }))) return;
       await prisma.deal.create({ data: { contactId, organizationId } });`,
    ],
    [
      "a counted list",
      `const { listIds } = req.body;
       await prisma.list.count({ where: { id: { in: listIds }, organizationId } });
       await prisma.campaign.create({ data: { lists: { create: listIds.map((listId) => ({ listId })) } } });`,
    ],
    ["a child of a looked-up parent", `await prisma.member.deleteMany({ where: { id: req.params.memberId, listId: list.id } });`],
    ["an ID from the found row", `const row = await load(); await prisma.deal.update({ where: { id: row.id }, data: {} });`],
  ])("accepts %s", (_name, body) => {
    expect(findProblems("x.ts", handler(body))).toEqual([]);
  });
});

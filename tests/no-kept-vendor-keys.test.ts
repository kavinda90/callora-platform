// CAL-073: a vendor key, or a client built from one, must not be kept for the life
// of the process. It would survive a rotation and leave no KeyAccessLog row after
// the first use. CAL-092: read the syntax tree, so that more forms are caught.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const ROOT = resolve(__dirname, "..");

/** Classes and factories whose result holds a vendor credential. */
const CLIENT_CLASS = /^(Stripe|Resend|GoogleGenerativeAI|Twilio|OpenAI|Anthropic|Vapi\w*Client|SecretsManagerClient)$/;
const CLIENT_FACTORY = /^(createTransport|getGenerativeModel)$/;
const CLIENT_TYPE = /\b(Stripe|Resend|GoogleGenerativeAI|GenerativeModel|Transporter|Twilio|OpenAI|Anthropic)\b/;
/** The last word of a name that says it holds a key or a client. */
const NAME_WORD = /^(key|apikey|secret|token|client|stripe|resend|gemini|genai|vapi|model|transporter|sdk)$/;
const HOLDER_WORD = /^(cache|map|promise|instance|ref)$/;
const VENDOR_ENV =
  /^(STRIPE|VAPI|RESEND|GEMINI|GOOGLE|SMTP|GHL|GOHIGHLEVEL|TWILIO|OPENAI|ANTHROPIC|OUTLOOK|MICROSOFT|SNDS)\w*(KEY|SECRET|TOKEN|PASS|PASSWORD)$/;
const SECRET_READERS = /^(getSecret|getSecretSync|getServiceSecret)$/;

function namesKeyOrClient(name: string): boolean {
  const words = name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
    .map((w) => w.replace(/s$/, ""));
  while (words.length > 1 && HOLDER_WORD.test(words[words.length - 1])) words.pop();
  const last = words[words.length - 1] ?? "";
  return NAME_WORD.test(last) || NAME_WORD.test(words.slice(-2).join(""));
}

/** Does `test` match any node that runs when this one is evaluated (function bodies don't)? */
function evaluates(node: ts.Node | undefined, test: (n: ts.Node) => boolean): boolean {
  if (!node || ts.isFunctionLike(node) || ts.isClassLike(node)) return false;
  // An immediately invoked function does run.
  if (ts.isCallExpression(node)) {
    let callee: ts.Expression = node.expression;
    while (ts.isParenthesizedExpression(callee)) callee = callee.expression;
    if (ts.isFunctionExpression(callee) || ts.isArrowFunction(callee)) {
      if (ts.forEachChild(callee.body, function walk(n): true | undefined {
        return test(n) || ts.forEachChild(n, walk) ? true : undefined;
      })) return true;
    }
  }
  return test(node) || ts.forEachChild(node, (child) => evaluates(child, test) || undefined) === true;
}

function calledName(node: ts.CallExpression): string {
  const callee = node.expression;
  if (ts.isIdentifier(callee)) return callee.text;
  return ts.isPropertyAccessExpression(callee) ? callee.name.text : "";
}

function buildsClient(node: ts.Node): boolean {
  if (ts.isNewExpression(node)) return CLIENT_CLASS.test(node.expression.getText());
  return ts.isCallExpression(node) && CLIENT_FACTORY.test(calledName(node));
}

function readsKey(node: ts.Node): boolean {
  if (ts.isCallExpression(node)) {
    if (SECRET_READERS.test(calledName(node))) return true;
    const first = node.arguments[0];
    // requireEnv("X") and the like.
    return /env/i.test(calledName(node)) && !!first && ts.isStringLiteral(first) && VENDOR_ENV.test(first.text);
  }
  const env = (e: ts.Expression) => e.getText() === "process.env";
  if (ts.isPropertyAccessExpression(node)) return env(node.expression) && VENDOR_ENV.test(node.name.text);
  return (
    ts.isElementAccessExpression(node) &&
    env(node.expression) &&
    ts.isStringLiteral(node.argumentExpression) &&
    VENDOR_ENV.test(node.argumentExpression.text)
  );
}

/** Names of the module variables and class fields in `source` that keep a key or a client. */
function keptIn(source: string): string[] {
  const file = ts.createSourceFile("f.ts", source, ts.ScriptTarget.Latest, true);
  const kept = new Set<string>();
  const moduleNames = new Set<string>();

  const check = (
    name: string,
    mutable: boolean,
    type: ts.TypeNode | undefined,
    value: ts.Expression | undefined,
  ) => {
    const container =
      !!value &&
      (ts.isObjectLiteralExpression(value) ||
        ts.isArrayLiteralExpression(value) ||
        (ts.isNewExpression(value) && /^(Weak)?(Map|Set)$/.test(value.expression.getText())));
    const typed = [type, ...(value && ts.isNewExpression(value) ? (value.typeArguments ?? []) : [])]
      .some((t) => t && CLIENT_TYPE.test(t.getText()));
    if (
      evaluates(value, buildsClient) ||
      evaluates(value, readsKey) ||
      ((mutable || container) && (typed || namesKeyOrClient(name)))
    ) kept.add(name);
  };

  for (const statement of file.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    const mutable = !(statement.declarationList.flags & ts.NodeFlags.Const);
    for (const d of statement.declarationList.declarations) {
      const name = d.name.getText();
      moduleNames.add(name);
      check(name, mutable, d.type, d.initializer);
    }
  }

  const visit = (node: ts.Node): void => {
    if (ts.isPropertyDeclaration(node)) {
      const fixed = node.modifiers?.some((m) => m.kind === ts.SyntaxKind.ReadonlyKeyword);
      // A readonly string constant is not a kept key; anything a key is put into is.
      const constant = fixed && !!node.initializer && ts.isStringLiteralLike(node.initializer);
      if (!constant) check(node.name.getText(), true, node.type, node.initializer);
    }
    if (ts.isParameter(node) && ts.isParameterPropertyDeclaration(node, node.parent)) {
      check(node.name.getText(), true, node.type, node.initializer);
    }
    // Built inside a function, stored outside it: `cache = new Stripe(k)`, `this.x = …`, `map.set(id, …)`.
    if (ts.isBinaryExpression(node) && ts.isAssignmentOperator(node.operatorToken.kind)) {
      let target: ts.Expression = node.left;
      while (ts.isElementAccessExpression(target)) target = target.expression;
      const outside = moduleNames.has(target.getText()) || target.getText().startsWith("this.");
      if (outside && evaluates(node.right, buildsClient)) kept.add(target.getText().replace(/^this\./, ""));
    }
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "set") {
      const target = node.expression.expression.getText();
      if (moduleNames.has(target) && node.arguments.some((a) => evaluates(a, buildsClient))) kept.add(target);
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return [...kept];
}

/** Reviewed, and allowed to stay. One entry per name, so a second one in the same file is still found. */
const ALLOWED: Record<string, string> = {
  "services/billing-service/src/services/stripe.ts: current": "rebuilt as soon as the key changes (CAL-073)",
  "services/api-gateway/src/lib/redis.ts: client": "a Redis connection, not a vendor client",
};

/**
 * Kept keys and clients that the wider check found and that are not fixed yet.
 * These are findings, not exceptions: fixing one fails this test until its line
 * is removed, and a new one fails it too.
 */
const STILL_KEPT: string[] = [
  // From the environment on purpose: `io` checks it before it starts (CAL-074, CAL-242).
  "services/calling-service/src/routes/webhook.ts: WEBHOOK_SECRET",
  // A Google access token kept until it expires. The daily warm-up job uses it.
  "services/notification-service/src/lib/postmaster.ts: cachedToken",
];

describe("the check", () => {
  it.each([
    ["a variable", "let cachedKey: string | null = null;", "cachedKey"],
    ["an exported variable", "export let cachedKey: string | undefined;", "cachedKey"],
    ["a cached model", "let cachedModel: GenerativeModel | null = null;", "cachedModel"],
    ["a private-style client", "let _stripe: Stripe | null = null;", "_stripe"],
    ["a Gemini library", "let genAI;", "genAI"],
    ["a Resend client", "let _resend: Resend | null = null;", "_resend"],
    ["a neutral name with a client type", "let current: { key: string; client: Stripe } | null = null;", "current"],
    ["a constant client", "const stripe = new Stripe(key);", "stripe"],
    ["a transport", "export const mailer = nodemailer.createTransport(options);", "mailer"],
    ["a Map of clients", "const byOrg = new Map<string, Stripe>();", "byOrg"],
    ["a Map named for clients", "const clients = new Map();", "clients"],
    ["a class field", "class A { private client: Stripe | null = null; }", "client"],
    ["a static class field", "class A { static apiKey?: string; }", "apiKey"],
    ["a constructor field", "class A { constructor(private readonly apiKey: string) {} }", "apiKey"],
    ["a client stored from a function", "let held: unknown; function f(k: string) { held = new Stripe(k); }", "held"],
    ["a client put in a module Map", "const m = new Map(); function f(k: string) { m.set(1, new Resend(k)); }", "m"],
    ["a client stored on this", "class A { sdk2: unknown; f(k: string) { this.sdk2 = new Stripe(k); } }", "sdk2"],
    ["a key read once from the environment", "const VAPI_KEY = process.env.VAPI_PRIVATE_KEY!;", "VAPI_KEY"],
    ["a secret read once by a helper", 'const HOOK = requireEnv("VAPI_WEBHOOK_SECRET");', "HOOK"],
    ["a secret read once from the store", 'const held = getSecret("X", "y");', "held"],
    ["a client built on load", "const x = (() => { return new Stripe(k); })();", "x"],
  ])("finds %s", (_form, source, name) => {
    expect(keptIn(source)).toContain(name);
  });

  it.each([
    "let keyCount = 0;",
    "let modelVersion: string | undefined;",
    "const meterItemCache = new Map<string, string>();",
    'const API_KEY_HEADER = "x-goog-api-key";',
    "const cacheKey = (id: string) => `org:${id}`;",
    "async function f() { const stripe = new Stripe(await getSecret('A', 'b')); return stripe; }",
    "export async function getModel() { let key = await getServiceSecret('A'); return key; }",
    "const URL = process.env.CALLING_SERVICE_URL;",
  ])("accepts %s", (source) => {
    expect(keptIn(source)).toEqual([]);
  });
});

it("no service keeps a vendor key or client", () => {
  const files = execFileSync("git", ["ls-files", "services/*/src/**.ts"], { cwd: ROOT, encoding: "utf8" })
    .split("\n")
    .filter((f) => f && !f.includes("__tests__"));
  expect(files.length).toBeGreaterThan(100);
  const found = files.flatMap((f) => keptIn(readFileSync(resolve(ROOT, f), "utf8")).map((name) => `${f}: ${name}`));
  // An entry that matches nothing any more must go.
  expect(Object.keys(ALLOWED).filter((entry) => !found.includes(entry))).toEqual([]);
  expect(found.filter((entry) => !(entry in ALLOWED)).sort()).toEqual(STILL_KEPT);
});

it("no hidden key of the admin page's list is read from the environment (CAL-074)", () => {
  const root = resolve(__dirname, "..");
  const catalog = readFileSync(resolve(root, "services/platform-service/src/lib/secretCatalog.ts"), "utf8");
  const hidden = [...catalog.matchAll(/key: "([A-Z0-9_]+)"[^\n]*/g)].filter(([line]) => !line.includes("cleartext: true")).map(([, key]) => key);
  expect(hidden).toEqual(expect.arrayContaining(["SMTP_PASS", "STRIPE_SECRET_KEY", "VAPI_PRIVATE_KEY", "GEMINI_API_KEY"]));
  const read = new RegExp(`process\\.env(?:\\.|\\[["'])(${hidden.join("|")})\\b|\\b(?:requireEnv|optionalEnv)\\(["'](${hidden.join("|")})["']`, "g");
  const found: string[] = [];
  for (const file of execFileSync("git", ["ls-files", "services/*/src/*.ts", "bundles/*/src/*.ts", "shared/src/*.ts"], { cwd: root, encoding: "utf8" }).split("\n")) {
    if (!file || file.includes("__tests__") || file.includes("/generated/")) continue;
    for (const [, a, b] of readFileSync(resolve(root, file), "utf8").matchAll(read)) found.push(`${file}: ${a ?? b}`);
  }
  expect(found).toEqual(["services/calling-service/src/routes/webhook.ts: VAPI_WEBHOOK_SECRET"]);
});

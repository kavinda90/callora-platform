/**
 * CAL-268 — every address the website calls exists: the gateway forwards it, and a
 * service has a route with that method and path.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Express } from "express";
import ts from "typescript";
import { beforeAll, expect, it, vi } from "vitest";
import { ROOT } from "./_helpers/crash-guard";
import { loadApp } from "./_helpers/load-app";

vi.hoisted(() => {
  Object.assign(process.env, {
    NODE_ENV: "test",
    NEXTAUTH_SECRET: "test-nextauth-secret-0123456789abcdef",
    PLATFORM_JWT_SECRET: "test-platform-secret-0123456789abcdef",
    DNC_HASH_PEPPER: "test-pepper",
    VAPI_WEBHOOK_SECRET: "test-vapi-secret",
    REDIS_URL: "redis://127.0.0.1:1",
  });
});
vi.mock("bullmq", async () => import("./_helpers/fake-bullmq"));
vi.mock("ioredis", async () => import("./_helpers/fake-ioredis"));

type Call = { method: string; path: string; where: string };

/** Functions that call the API: which argument is the path, and the method if it is fixed. */
const CALLERS: Record<string, { path: number; method?: string; methodArg?: number; prefix?: string }> = {
  fetchWithAuth: { path: 0 },
  fetch: { path: 0 },
  callApi: { path: 2, methodArg: 1 },
  platformFetch: { path: 0, prefix: "/platform" },
  platformPost: { path: 0, method: "POST", prefix: "/platform" },
  platformPatch: { path: 0, method: "PATCH", prefix: "/platform" },
  tenantGet: { path: 0 },
  // Used in one file each.
  "actions/plan.ts call": { path: 1, methodArg: 0, prefix: "/billing" },
  "actions/gdpr.ts getJson": { path: 0, method: "GET" },
  "actions/team.ts sendInvitation": { path: 0, method: "POST" },
  "actions/team.ts withLink": { path: 0, method: "POST", prefix: "/auth/invitations/" },
  "tenants/[id]/StatusControls.tsx save": { path: 0, method: "PATCH", prefix: "/platform" },
};

const callerOf = (file: string, name: string) =>
  Object.hasOwn(CALLERS, name) ? CALLERS[name] : Object.entries(CALLERS).find(([key]) => `${file} ${name}`.endsWith(`/${key}`))?.[1];

/** An address whose last part is one of a few words. */
const ONE_OF: Record<string, string[]> = { "/api/platform/dlq/:x/:x/:x": ["/api/platform/dlq/:x/:x/retry", "/api/platform/dlq/:x/:x/discard"] };
/** Put together in a way that this test can't read. */
const BY_HAND: Record<string, [string, string]> = {
  "frontend/src/app/admin/login/page.tsx loginUrl()": ["POST", "/api/platform/auth/login"],
  "frontend/src/app/status/page.tsx `${GATEWAY_URL}/api/status`": ["GET", "/api/status"],
};
/** Never called: auth-service has neither, and the login page shows neither (CAL-279). */
const NOT_BUILT = ["POST /api/auth/2fa/login", "POST /api/auth/sso/exchange"];

const files = execFileSync("git", ["ls-files", "frontend/src"], { cwd: ROOT, encoding: "utf8" })
  .trim()
  .split("\n")
  .filter((file) => /\.tsx?$/.test(file) && !file.includes("__tests__"));

function callsIn(file: string): { calls: Call[]; unread: string[] } {
  const source = ts.createSourceFile(file, readFileSync(join(ROOT, file), "utf8"), ts.ScriptTarget.Latest, true);
  const constants = new Map<string, ts.Expression | null>();
  const calls: Call[] = [];
  const unread: string[] = [];
  const collect = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      // Two of the same name can't be told apart.
      constants.set(node.name.text, constants.has(node.name.text) ? null : node.initializer);
    }
    ts.forEachChild(node, collect);
  };
  collect(source);

  /** The path with ":x" for each value; null if it can't be read. */
  const read = (node: ts.Expression): string | null => {
    if (ts.isStringLiteralLike(node)) return node.text;
    if (ts.isIdentifier(node)) {
      if (/^(API|API_URL)$/.test(node.text)) return "";
      const value = constants.get(node.text);
      return value ? read(value) : null;
    }
    if (ts.isCallExpression(node) && node.expression.getText() === "apiUrl") return read(node.arguments[1]);
    if (ts.isConditionalExpression(node)) return read(node.whenTrue);
    if (!ts.isTemplateExpression(node)) return null;
    let text = node.head.text;
    for (const span of node.templateSpans) {
      const value = read(span.expression);
      // After a slash it is a part of the path, elsewhere the query.
      if (value !== null && /^(\/|$)/.test(value)) text += value;
      else if (text.endsWith("/")) text += ":x";
      else if (!text.includes("?")) text += "?";
      text += span.literal.text;
    }
    return text;
  };

  const visit = (node: ts.Node, within: string): void => {
    const inside = ts.isFunctionDeclaration(node) && node.name ? node.name.text : within;
    ts.forEachChild(node, (child) => visit(child, inside));
    if (!ts.isCallExpression(node) || !ts.isIdentifier(node.expression)) return;
    const caller = callerOf(file, node.expression.text);
    // Inside such a function the path is its argument: its own calls are read instead.
    if (!caller || (callerOf(file, inside) && node.expression.text !== inside)) return;
    const where = `${file}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1}`;
    const path = node.arguments[caller.path] && read(node.arguments[caller.path]);
    if (path === null || path === undefined || !(caller.prefix?.endsWith("/") || path.startsWith("/"))) {
      const text = `${file} ${node.arguments[caller.path]?.getText()}`;
      const known = BY_HAND[text];
      return void (known ? calls.push({ method: known[0], path: known[1], where }) : unread.push(`${where} ${text}`));
    }
    let method = caller.method ?? "GET";
    const given = caller.methodArg !== undefined ? node.arguments[caller.methodArg] : undefined;
    if (given && ts.isStringLiteralLike(given)) method = given.text;
    const options = node.arguments[caller.path + 1];
    if (!caller.method && !given && options) {
      // `method` could be hidden in a variable or a spread.
      if (!ts.isObjectLiteralExpression(options) || options.properties.some(ts.isSpreadAssignment)) return void unread.push(`${where} options`);
      const set = options.properties.find((p) => p.name?.getText() === "method");
      if (set) {
        if (!ts.isPropertyAssignment(set) || !ts.isStringLiteralLike(set.initializer)) return void unread.push(`${where} method`);
        method = set.initializer.text;
      }
    }
    const full = `/api${caller.prefix ?? ""}${path.split("?")[0]}`.replace(/(.)\/$/, "$1");
    for (const one of ONE_OF[full] ?? [full]) calls.push({ method: method.toUpperCase(), path: one, where });
  };
  visit(source, "");
  return { calls, unread };
}

type Layer = { name: string; regexp: RegExp & { fast_slash?: boolean }; route?: { path: string; methods: Record<string, boolean> }; handle: { stack: Layer[] } };
const SERVICES = ["auth", "campaign", "lead", "calling", "crm", "billing", "platform", "notification", "analytics"];
let gateway: Layer[];
const services: Layer[][] = [];
beforeAll(async () => {
  const stackOf = (app: Express) => (app as unknown as { _router: { stack: Layer[] } })._router.stack;
  gateway = stackOf(await loadApp("services/api-gateway/src/index.ts"));
  for (const name of SERVICES) {
    const { createApp } = await import(`../services/${name}-service/src/app.ts`);
    services.push(stackOf(createApp()));
  }
}, 60_000);

const matches = (layer: Layer, path: string) => layer.regexp.fast_slash || layer.regexp.test(path);
function hasRoute(stack: Layer[], method: string, path: string): boolean {
  return stack.some((layer) => {
    if (layer.route) return Boolean(layer.route.methods[method.toLowerCase()]) && layer.regexp.test(path);
    if (layer.name !== "router" || !matches(layer, path)) return false;
    const mount = layer.regexp.fast_slash ? "" : layer.regexp.exec(path)![0].replace(/\/$/, "");
    return hasRoute(layer.handle.stack, method, path.slice(mount.length) || "/");
  });
}

const found = files.map(callsIn);

it("reads every address", () => {
  expect(found.flatMap((f) => f.unread)).toEqual([]);
  expect(found.flatMap((f) => f.calls).length).toBeGreaterThan(200);
});

it("a wrong path or method is noticed", () => {
  const known = (method: string, path: string) => services.some((stack) => hasRoute(stack, method, path));
  expect(known("GET", "/api/contacts/:x/timeline")).toBe(true);
  expect(known("POST", "/api/contacts/:x/timeline")).toBe(false);
  expect(known("GET", "/api/contacts/:x/history")).toBe(false);
});

it("each one has a route", () => {
  const dead = found
    .flatMap((f) => f.calls)
    .filter(({ method, path }) => {
      if (NOT_BUILT.includes(`${method} ${path}`)) return false;
      if (hasRoute(gateway, method, path)) return false;
      const forwarded = gateway.some((layer) => !layer.regexp.fast_slash && layer.name !== "limit" && matches(layer, path));
      return !forwarded || !services.some((stack) => hasRoute(stack, method, path));
    });
  expect(dead.map(({ method, path, where }) => `${method} ${path} (${where})`)).toEqual([]);
});

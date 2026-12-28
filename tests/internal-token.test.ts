/**
 * CAL-069: once INTERNAL_SERVICE_TOKEN is set, the io bundle refuses every
 * /internal request without it. So each one must be sent with internalHeaders().
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import ts from "typescript";
import { afterEach, describe, expect, it, vi } from "vitest";
import { internalHeaders, requireInternalToken } from "../shared/src/internal";

const ROOT = resolve(__dirname, "..");
/** These build the header themselves, from before the helper. */
const OWN_HEADER = /headers\["x-internal-token"\] = token|h\["x-internal-token"\] = INTERNAL_TOKEN/;

/** The fetch calls to an /internal route that don't pass the token on. */
function withoutToken(source: string): string[] {
  const file = ts.createSourceFile("x.ts", source, ts.ScriptTarget.Latest, true);
  const internalNames = new Set<string>();
  const found: string[] = [];
  const isInternal = (node: ts.Node) => /\/internal\//.test(node.getText(file));
  const visit = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && node.initializer && !ts.isFunctionLike(node.initializer)) {
      if (/^[`"']/.test(node.initializer.getText(file)) && isInternal(node.initializer)) {
        internalNames.add(node.name.getText(file));
      }
    }
    if (ts.isCallExpression(node) && node.expression.getText(file) === "fetch" && node.arguments.length) {
      const [url, init] = node.arguments;
      if (isInternal(url) || internalNames.has(url.getText(file))) {
        const options = init?.getText(file) ?? "";
        const own = OWN_HEADER.test(source) && /headers(,|: headers\(\))/.test(options);
        if (!options.includes("internalHeaders()") && !own) found.push(url.getText(file));
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

describe("internalHeaders", () => {
  afterEach(() => vi.unstubAllEnvs());
  it("holds the token when there is one, read on every call", () => {
    vi.stubEnv("INTERNAL_SERVICE_TOKEN", "");
    expect(internalHeaders()).toEqual({ "Content-Type": "application/json" });
    vi.stubEnv("INTERNAL_SERVICE_TOKEN", "t1");
    expect(internalHeaders()).toEqual({ "Content-Type": "application/json", "x-internal-token": "t1" });
  });
});

describe("requireInternalToken", () => {
  afterEach(() => vi.unstubAllEnvs());
  const passes = (header?: string | string[]) => {
    const next = vi.fn();
    const status = vi.fn(() => ({ json: vi.fn() }));
    requireInternalToken({ headers: { "x-internal-token": header } } as never, { status } as never, next);
    expect(status.mock.calls).toEqual(next.mock.calls.length ? [] : [[401]]);
    return next.mock.calls.length === 1;
  };
  it("lets only the right token through", () => {
    vi.stubEnv("INTERNAL_SERVICE_TOKEN", "t1");
    expect([undefined, "", "t2", "t", "t1, t1", ["t1"], "t1"].map((h) => passes(h))).toEqual([false, false, false, false, false, false, true]);
  });
  it("lets everything through when no token is set, in development", () => {
    vi.stubEnv("INTERNAL_SERVICE_TOKEN", "");
    expect([undefined, "", "t1"].map((h) => passes(h))).toEqual([true, true, true]);
  });
});

describe("the check", () => {
  it.each([
    'fetch(`${U}/internal/call`, { method: "POST", headers: { "Content-Type": "application/json" } })',
    "fetch(`${U}/internal/call`)",
    "const url = `${U}/internal/x`; fetch(url, { headers: {} })",
  ])("finds %s", (source) => expect(withoutToken(source)).toHaveLength(1));
  it.each([
    "fetch(`${U}/internal/call`, { headers: internalHeaders() })",
    "fetch(`${U}/api/call`, { headers: {} })",
  ])("accepts %s", (source) => expect(withoutToken(source)).toEqual([]));
});

it("every request to an /internal route sends the token", () => {
  const files = execFileSync("git", ["ls-files", "services/*/src/**.ts", "shared/src/**.ts", "bundles/*/src/**.ts"], {
    cwd: ROOT,
    encoding: "utf8",
  })
    .split("\n")
    .filter((f) => f && !f.includes("__tests__") && !f.includes("/generated/"));
  let requests = 0;
  const missing = files.flatMap((f) => {
    const source = readFileSync(resolve(ROOT, f), "utf8");
    if (!source.includes("/internal/")) return [];
    requests += source.split("/internal/").length - 1;
    return withoutToken(source).map((url) => `${f}: ${url}`);
  });
  expect(requests).toBeGreaterThan(25);
  expect(missing).toEqual([]);
});

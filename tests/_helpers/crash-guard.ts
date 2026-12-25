/** CAL-067 — small HTTP helpers shared by the crash guard tests. */
import http from "node:http";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import type { AddressInfo } from "node:net";

export const ROOT = resolve(__dirname, "..", "..");

export interface Answer {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
  /** False when the connection closed before the answer was whole. */
  complete: boolean;
}

/** One request. Rejects when nothing at all comes back within `timeoutMs`. */
export function request(
  port: number,
  path: string,
  opts: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    timeoutMs?: number;
    /** Reuse connections: thousands of one-off sockets use up the machine's ports. */
    agent?: http.Agent;
  } = {}
): Promise<Answer> {
  const { method = "GET", headers = {}, body, timeoutMs = 3000, agent = false } = opts;
  return new Promise((done, fail) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path,
        method,
        agent,
        headers: body === undefined ? headers : { "content-length": String(Buffer.byteLength(body)), ...headers },
      },
      (res) => {
        let text = "";
        const finish = () => {
          clearTimeout(timer);
          done({ status: res.statusCode ?? 0, headers: res.headers, body: text, complete: res.complete });
        };
        res.setEncoding("utf8");
        res.on("data", (chunk) => (text += chunk));
        res.on("error", () => undefined);
        res.on("close", finish);
      }
    );
    const timer = setTimeout(() => {
      req.destroy();
      fail(new Error(`no complete answer within ${timeoutMs} ms: ${method} ${path}`));
    }, timeoutMs);
    req.on("error", (err) => {
      clearTimeout(timer);
      fail(err);
    });
    req.end(body);
  });
}

/** Serve an Express app (or any request listener) on a free port. */
export async function serve(handler: http.RequestListener): Promise<{ port: number; close(): Promise<void> }> {
  const server = http.createServer(handler);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  return {
    port: (server.address() as AddressInfo).port,
    close: () =>
      new Promise<void>((r) => {
        server.closeAllConnections();
        server.close(() => r());
      }),
  };
}

/** TypeScript sources of every service and bundle (no tests, no build output). */
export function sourceFiles(): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      if (name === "__tests__" || name === "node_modules") continue;
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else if (name.endsWith(".ts") && !name.endsWith(".d.ts") && !name.endsWith(".test.ts")) out.push(path);
    }
  };
  for (const group of ["services", "bundles"]) {
    for (const pkg of packagesIn(group)) walk(join(ROOT, group, pkg, "src"));
  }
  return out;
}

export function packagesIn(group: string): string[] {
  return readdirSync(join(ROOT, group)).filter((name) => statSync(join(ROOT, group, name)).isDirectory());
}

/** An entry point is a source file that loads the environment. */
export function entryPoints(): string[] {
  return sourceFiles().filter((file) => /^import\s+["']dotenv\/config["'];?/m.test(readFileSync(file, "utf8")));
}

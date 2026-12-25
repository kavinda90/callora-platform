/**
 * CAL-067 — the last-resort process handlers, in real processes.
 *
 * An unhandled rejection and an uncaught exception are logged without the error
 * text and the process keeps serving; a startup failure still exits.
 */
import { describe, it, expect, afterEach } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import http from "node:http";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { ROOT, request } from "./_helpers/crash-guard";

const MARKER = "MARKER-child-b42d";
const children: ChildProcess[] = [];
const servers: http.Server[] = [];

afterEach(() => {
  for (const child of children.splice(0)) child.kill("SIGKILL");
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    server.close();
  }
});

interface Child {
  process: ChildProcess;
  output(): string;
  exited: Promise<number | string>;
}

function start(args: string[], env: Record<string, string> = {}): Child {
  const child = spawn(process.execPath, ["--import", "tsx", join(ROOT, "tests/fixtures/crash-child.ts"), ...args], {
    cwd: ROOT,
    // A clean environment, so no DSN, port or log level leaks in from the machine.
    env: { PATH: process.env.PATH ?? "", NODE_ENV: "production", ...env },
  });
  children.push(child);
  let output = "";
  child.stdout.on("data", (c) => (output += c));
  child.stderr.on("data", (c) => (output += c));
  const exited = new Promise<number | string>((r) => child.on("close", (code, signal) => r(code ?? signal ?? "?")));
  return { process: child, output: () => output, exited };
}

async function until<T>(what: string, probe: () => T | undefined | Promise<T | undefined>, child?: Child): Promise<T> {
  const deadline = Date.now() + 15_000;
  for (;;) {
    const value = await probe();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}\n${child?.output() ?? ""}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

async function listen(handler: http.RequestListener): Promise<number> {
  const server = http.createServer(handler);
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, () => r()));
  return (server.address() as AddressInfo).port;
}

/** A stand-in for Sentry's ingest endpoint. */
async function sentrySink(): Promise<{ dsn: string; received(): string }> {
  let received = "";
  const port = await listen((req, res) => {
    req.on("data", (c) => (received += c));
    req.on("end", () => res.end("{}"));
  });
  return { dsn: `http://public@127.0.0.1:${port}/1`, received: () => received };
}

describe.each([
  ["a service, no SENTRY_DSN", "shared", false],
  ["a service, with SENTRY_DSN", "shared", true],
  ["the gateway, no SENTRY_DSN", "gateway", false],
  ["the gateway, with SENTRY_DSN", "gateway", true],
])("process handlers: %s", (_label, variant, withSentry) => {
  it("logs a rejection and two exceptions without the error text and keeps serving", async () => {
    const sink = withSentry ? await sentrySink() : undefined;
    const child = start([variant], sink ? { SENTRY_DSN: sink.dsn } : {});
    const port = Number(await until("listening", () => /PORT (\d+)/.exec(child.output())?.[1], child));

    // Sentry loads after start and adds its own listener for each event.
    const expected = withSentry ? 2 : 1;
    await until("listeners", async () => {
      const counts = JSON.parse((await request(port, "/ping")).body);
      return counts.exception === expected && counts.rejection === expected;
    }, child);

    const logged = (kind: string) =>
      child
        .output()
        .split("\n")
        .filter((l) => l.startsWith("{") && l.includes(`"kind":"${kind}"`))
        .map((l) => JSON.parse(l));

    await request(port, "/rejection");
    await until("the rejection line", () => logged("rejection").length >= 1, child);
    await request(port, "/exception");
    await until("the exception line", () => logged("exception").length >= 1, child);
    await request(port, "/exception");
    await until("the second exception line", () => logged("exception").length >= 2, child);
    if (sink) await until("Sentry to receive the report", () => sink.received().includes(MARKER), child);
    await new Promise((r) => setTimeout(r, 200));

    expect((await request(port, "/ping")).status).toBe(200);
    expect(child.process.exitCode).toBeNull();
    expect(logged("rejection")).toHaveLength(1);
    expect(logged("exception")).toHaveLength(2);
    expect(logged("rejection")[0]).toMatchObject({ app: "fixture", errorName: "TypeError" });
    expect(logged("exception")[0]).toMatchObject({ app: "fixture", errorName: "RangeError" });
    expect(logged("exception")[0].frames.length).toBeGreaterThan(0);
    expect(child.output()).not.toContain(MARKER);

    if (variant === "shared") {
      const metrics = (await request(port, "/metrics")).body;
      expect(metrics).toMatch(/callora_errors_total\{service="fixture",kind="rejection",route="none",status="none"\} 1$/m);
      expect(metrics).toMatch(/callora_errors_total\{service="fixture",kind="exception",route="none",status="none"\} 2$/m);
    }
  }, 30_000);

  it("answers a failing request without the error text, and Sentry still receives it", async () => {
    const sink = withSentry ? await sentrySink() : undefined;
    const child = start([variant], sink ? { SENTRY_DSN: sink.dsn } : {});
    const port = Number(await until("listening", () => /PORT (\d+)/.exec(child.output())?.[1], child));
    if (sink) {
      await until("Sentry to load", async () => JSON.parse((await request(port, "/ping")).body).exception === 2, child);
    }

    const res = await request(port, "/failing-request");

    expect(res).toMatchObject({ status: 500, body: '{"error":"Internal server error"}' });
    if (sink) await until("Sentry to receive it", () => sink.received().includes(`${MARKER} request`), child);
    await until("the log line", () => child.output().includes('"kind":"request"'), child);
    expect(child.output()).not.toContain(MARKER);
  }, 30_000);

  it("still exits non-zero when the port is in use", async () => {
    const sink = withSentry ? await sentrySink() : undefined;
    const port = await listen((_req, res) => res.end());
    const child = start([variant], { PORT: String(port), ...(sink ? { SENTRY_DSN: sink.dsn } : {}) });

    const code = await Promise.race([child.exited, new Promise((r) => setTimeout(() => r("still running"), 10_000))]);

    expect(code, child.output()).toBe(1);
    expect(child.output()).toContain("EADDRINUSE");
  }, 30_000);

  it("still exits non-zero when startup throws", async () => {
    const sink = withSentry ? await sentrySink() : undefined;
    const child = start([variant, "throws"], sink ? { SENTRY_DSN: sink.dsn } : {});

    const code = await Promise.race([child.exited, new Promise((r) => setTimeout(() => r("still running"), 10_000))]);

    expect(code, child.output()).toBe(1);
  }, 30_000);
});

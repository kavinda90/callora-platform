/**
 * The setup file every vitest config loads: nothing reaches outside this
 * machine. Only reserved names (.invalid) and unroutable addresses (TEST-NET-1)
 * are used here, so that a broken guard still reaches no vendor.
 */
import { describe, it, expect, afterAll } from "vitest";
import { execFile, execFileSync, execSync, fork, spawn, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import dns, { lookup, promises as dnsPromises } from "node:dns";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { Worker } from "node:worker_threads";
import type { AddressInfo } from "node:net";

const ROOT = resolve(__dirname, "..");
const GUARD = join(ROOT, "tests/_setup/network-guard.cjs");
const guard = createRequire(import.meta.url)(GUARD) as { take(): string[]; isLoopback(h: string): boolean };

const HOSTS = ["example.invalid", "192.0.2.1"];
const BLOCKED = /Outside network blocked in tests: .*(example\.invalid|192\.0\.2\.1)/;

/** The error of an emitter that must fail. */
function failure(emitter: NodeJS.EventEmitter): Promise<Error> {
  return new Promise((done, fail) => {
    emitter.once("error", done);
    emitter.once("connect", () => fail(new Error("connected")));
    emitter.once("response", () => fail(new Error("answered")));
  });
}

function expectRecorded(host: string): void {
  const attempts = guard.take();
  expect(attempts.length).toBeGreaterThan(0);
  for (const attempt of attempts) expect(attempt).toContain(host);
}

describe.each(HOSTS)("TCP to %s is blocked", (host) => {
  const paths: [string, () => Promise<unknown>][] = [
    ["fetch", () => fetch(`http://${host}/`).then(() => Promise.reject(new Error("answered")), (e) => e.cause)],
    ["fetch over TLS", () => fetch(`https://${host}/`).then(() => Promise.reject(new Error("answered")), (e) => e.cause)],
    ["http.get", () => failure(http.get(`http://${host}/`))],
    ["https.get", () => failure(https.get(`https://${host}/`))],
    ["http.request with a keep-alive agent", () => failure(http.request({ host, agent: new http.Agent({ keepAlive: true }) }).end())],
    ["net.connect", () => failure(net.connect(443, host))],
    ["net.createConnection with options", () => failure(net.createConnection({ host, port: 443 }))],
    ["new Socket().connect", () => failure(new net.Socket().connect(443, host))],
    ["tls.connect", () => failure(tls.connect(443, host))],
    ["tls.connect with options", () => failure(tls.connect({ host, port: 443 }))],
  ];

  it.each(paths)("%s", async (_name, attempt) => {
    const started = Date.now();
    const err = (await attempt()) as Error;
    expect(err.message).toMatch(BLOCKED);
    expect(err.message).toContain(host);
    expect(Date.now() - started).toBeLessThan(1000);
    expectRecorded(host);
  });
});

describe("DNS is blocked", () => {
  const host = "example.invalid";
  const callback = (run: (cb: (e: Error | null) => void) => void) =>
    new Promise<unknown>((done) => run((e) => done(e)));
  const rejected = (p: Promise<unknown>) => p.then(() => "resolved", (e) => e);

  const paths: [string, () => Promise<unknown>][] = [
    ["dns.lookup", () => callback((cb) => dns.lookup(host, cb))],
    ["dns.lookup imported by name", () => callback((cb) => lookup(host, { all: true }, cb))],
    ["promisify(dns.lookup)", () => rejected(promisify(dns.lookup)(host))],
    ["dns.promises.lookup", () => rejected(dnsPromises.lookup(host))],
    ["node:dns/promises", async () => rejected((await import("node:dns/promises")).lookup(host))],
    ["dns.resolve", () => callback((cb) => dns.resolve(host, cb))],
    ["dns.resolve4", () => callback((cb) => dns.resolve4(host, cb))],
    ["dns.promises.resolveMx", () => rejected(dnsPromises.resolveMx(host))],
    ["dns.promises.resolveTxt", () => rejected(dnsPromises.resolveTxt(host))],
    ["Resolver", () => callback((cb) => new dns.Resolver().resolve4(host, cb))],
    ["promises.Resolver", () => rejected(new dnsPromises.Resolver().resolveCname(host))],
  ];

  it.each(paths)("%s", async (_name, attempt) => {
    expect(((await attempt()) as Error).message).toMatch(BLOCKED);
    expectRecorded(host);
  });

  it("a reverse lookup of an outside address", async () => {
    expect(((await rejected(dnsPromises.reverse("192.0.2.1"))) as Error).message).toMatch(BLOCKED);
    expectRecorded("192.0.2.1");
  });

  it("but not the lookup of an IP literal, which asks no server", async () => {
    await expect(dnsPromises.lookup("192.0.2.1")).resolves.toEqual({ address: "192.0.2.1", family: 4 });
    expect(guard.take()).toEqual([]);
  });
});

describe("loopback and Unix sockets still work", () => {
  const servers: net.Server[] = [];
  const dir = mkdtempSync(join(tmpdir(), "guard-"));
  afterAll(() => {
    for (const s of servers) s.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const listen = async (...where: [number, string] | [string]) => {
    const server = http.createServer((_req, res) => res.end("ok"));
    servers.push(server);
    await new Promise<void>((done) => server.listen(...(where as [string]), () => done()));
    return server.address() as AddressInfo;
  };

  it("fetch to 127.0.0.1, localhost and ::1", async () => {
    const v4 = await listen(0, "127.0.0.1");
    const v6 = await listen(0, "::1");
    const any = await listen(0, "localhost");
    for (const url of [`http://127.0.0.1:${v4.port}`, `http://[::1]:${v6.port}`, `http://localhost:${any.port}`]) {
      expect(await (await fetch(url)).text()).toBe("ok");
    }
    await expect(dnsPromises.lookup("localhost")).resolves.toBeDefined();
    expect(guard.take()).toEqual([]);
  });

  it("a Unix socket", async () => {
    const path = join(dir, "s");
    await listen(path);
    const socket = net.connect(path);
    await new Promise((done, fail) => socket.once("connect", () => done(null)).once("error", fail));
    socket.destroy();
    expect(guard.take()).toEqual([]);
  });

  it("knows which addresses are loopback", () => {
    for (const h of ["localhost", "LOCALHOST.", "127.0.0.1", "127.9.9.9", "::1", "[::1]", "::ffff:127.0.0.1", "0.0.0.0", "::"]) {
      expect(guard.isLoopback(h), h).toBe(true);
    }
    for (const h of ["127.example.invalid", "localhost.example.invalid", "192.0.2.1", "::ffff:192.0.2.1", "fe80::1", "10.0.0.1"]) {
      expect(guard.isLoopback(h), h).toBe(false);
    }
  });
});

describe("processes and threads a test starts are guarded too", () => {
  // Swallows the error, as code under test might, and says what it was.
  const SCRIPT = `fetch("http://192.0.2.1/").catch((e) => console.log(e.cause.message))`;
  // An explicit environment without NODE_OPTIONS, as the crash-guard tests use.
  const env = { PATH: process.env.PATH ?? "" };
  const node = process.execPath;
  const collect = (child: ReturnType<typeof spawn>) =>
    new Promise<string>((done) => {
      let out = "";
      child.stdout?.on("data", (c) => (out += c));
      child.on("close", () => done(out));
    });

  const starts: [string, () => Promise<string>][] = [
    ["spawn", () => collect(spawn(node, ["-e", SCRIPT]))],
    ["spawn with its own env", () => collect(spawn(node, ["-e", SCRIPT], { env }))],
    ["spawn with --import tsx", () => collect(spawn(node, ["--import", "tsx", "-e", SCRIPT], { env, cwd: ROOT }))],
    ["execFile with its own env", async () => (await promisify(execFile)(node, ["-e", SCRIPT], { env })).stdout],
    ["execFileSync", async () => execFileSync(node, ["-e", SCRIPT], { encoding: "utf8" })],
    ["execFileSync with its own env", async () => execFileSync(node, ["-e", SCRIPT], { env, encoding: "utf8" })],
    ["execSync", async () => execSync(`"${node}" -e '${SCRIPT}'`, { env, encoding: "utf8" })],
    ["spawnSync", async () => spawnSync(node, ["-e", SCRIPT], { env, encoding: "utf8" }).stdout],
    [
      "a grandchild",
      () => collect(spawn(node, ["-e", `require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(SCRIPT)}], { env: {}, stdio: "inherit" })`], { env })),
    ],
    [
      "fork",
      async () => {
        const script = join(ROOT, "tests/fixtures/network-guard/forked.cjs");
        return collect(fork(script, [], { env, silent: true }));
      },
    ],
    [
      "a worker thread",
      () =>
        new Promise<string>((done, fail) => {
          const worker = new Worker(SCRIPT, { eval: true, stdout: true });
          let out = "";
          worker.stdout.on("data", (c) => (out += c));
          worker.on("error", fail);
          worker.on("exit", () => done(out));
        }),
    ],
    [
      "node --import of the guard, as a scratch script would",
      // A shell, so that nothing adds the guard except the flag itself.
      async () => execFileSync("/bin/sh", ["-c", `env -i "${node}" --import "${GUARD}" -e '${SCRIPT}'`], { encoding: "utf8" }),
    ],
  ];

  it.each(starts)("%s", async (name, start) => {
    expect(await start()).toMatch(BLOCKED);
    // The last one has no environment to record into.
    if (name.startsWith("node --import")) expect(guard.take()).toEqual([]);
    else expectRecorded("192.0.2.1");
  });
});

it("every vitest config loads the setup file", () => {
  const configs = readdirSync(join(ROOT, "services"))
    .map((name) => join("services", name, "vitest.config.ts"))
    .filter((path) => existsSync(join(ROOT, path)));
  expect(configs.length).toBeGreaterThanOrEqual(10);
  for (const config of [...configs, "vitest.root.config.ts"]) {
    expect(readFileSync(join(ROOT, config), "utf8"), config).toMatch(/setupFiles:.*tests\/_setup\/no-outside-network\.ts/);
  }
});

it("fails the test when the code under test swallows the error", () => {
  const run = spawnSync(
    process.execPath,
    [join(ROOT, "node_modules/vitest/vitest.mjs"), "run", "--config", "tests/fixtures/network-guard/vitest.config.ts"],
    { cwd: ROOT, encoding: "utf8", env: { PATH: process.env.PATH ?? "", NO_COLOR: "1" }, timeout: 30_000 },
  );
  const output = `${run.stdout}${run.stderr}`;
  // The inner run keeps its own record.
  expect(guard.take()).toEqual([]);
  expect(run.status).toBe(1);
  expect(output).toContain("Outside network blocked in tests: connect example.invalid:443");
  expect(output).toContain("Outside network blocked in tests: connect 192.0.2.1:80");
  expect(output).toMatch(/Tests\s+3 failed \| 1 passed/);
  expect(output).toMatch(/Test Files\s+2 failed/);
}, 40_000);

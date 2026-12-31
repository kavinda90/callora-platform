/** CAL-317: the live status page must not say "ok" while the database can't be reached. */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { buildHealthBody } from "../shared/src/observability/health";
import { serve } from "./_helpers/crash-guard";
import { loadApp } from "./_helpers/load-app";

vi.mock("bullmq", () => import("./_helpers/fake-bullmq"));
vi.mock("ioredis", () => import("./_helpers/fake-ioredis"));

describe("buildHealthBody", () => {
  afterEach(() => vi.useRealTimers());

  it("says which part failed", async () => {
    const down = async () => { throw new Error("db.internal"); };
    const ok = async () => 1;
    expect(await buildHealthBody({ serviceName: "x", pingDb: ok, pingQueue: ok })).toMatchObject({ status: "ok", db: "ok", queue: "ok" });
    const body = await buildHealthBody({ serviceName: "x", pingDb: down, pingQueue: ok });
    expect(body).toMatchObject({ status: "degraded", db: "error", queue: "ok" });
    expect(JSON.stringify(body)).not.toContain("internal");
  });

  it("doesn't wait for a database that never answers", async () => {
    vi.useFakeTimers();
    const never = () => new Promise(() => undefined);
    const body = buildHealthBody({ serviceName: "x", pingDb: never, pingQueue: never });
    // Less than the 2.5 seconds that the status page waits, for both together.
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await body).toMatchObject({ status: "degraded", db: "error", queue: "error" });
  });

  it("asks once for requests that come together, and again later", async () => {
    vi.useFakeTimers();
    let answer = (_: unknown) => {};
    const pingDb = vi.fn(() => new Promise((ok) => (answer = ok)));
    const ask = () => buildHealthBody({ serviceName: "x", pingDb });
    const both = Promise.all([ask(), ask()]);
    await vi.advanceTimersByTimeAsync(2_000);
    expect((await both).map((b) => b.db)).toEqual(["error", "error"]);
    // Still running: no second check is added.
    const third = ask();
    expect(pingDb).toHaveBeenCalledTimes(1);
    answer(1);
    expect((await third).db).toBe("ok");
    void ask();
    expect(pingDb).toHaveBeenCalledTimes(2);
    // That one never ends, and is given up.
    await vi.advanceTimersByTimeAsync(16_000);
    void ask();
    expect(pingDb).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(16_000);
  });

  it("a check that fails at once stops nothing", async () => {
    const pingDb = vi.fn(async () => { throw new Error("away"); });
    for (let i = 0; i < 2; i++) expect((await buildHealthBody({ serviceName: "x", pingDb })).db).toBe("error");
    expect(pingDb).toHaveBeenCalledTimes(2);
  });
});

it.each(["core", "io"])("%s asks the database", (bundle) => {
  expect(readFileSync(`bundles/${bundle}/src/index.ts`, "utf8")).toMatch(/"\/health",\s*makeHealthHandler\(\{ serviceName: SERVICE, pingDb: \(\) => prisma\.\$queryRaw`SELECT 1` \}\)/);
});

it.each(["coldEmailSequences", "emailMarketing"])("the import in %s.ts uses csvUpload", (file) => {
  expect(readFileSync(`services/notification-service/src/routes/${file}.ts`, "utf8")).toMatch(/import",\n {2}csvUpload,\n {2}async/);
});

describe("GET /api/status", () => {
  const realFetch = globalThis.fetch;
  let server: Awaited<ReturnType<typeof serve>>;
  let core: object = {};
  let asked = 0;
  beforeAll(async () => {
    vi.stubEnv("NEXTAUTH_SECRET", "test-nextauth-secret-0123456789abcdef");
    vi.stubEnv("PLATFORM_JWT_SECRET", "test-platform-secret-0123456789abcdef");
    vi.resetModules();
    server = await serve((await loadApp("bundles/edge/src/index.ts")) as never);
    vi.stubGlobal("fetch", async (url: string) => (asked++,
      new Response(JSON.stringify(String(url).includes("core") || String(url).includes("4002") ? core : { status: "ok" }))));
  }, 30_000);
  afterAll(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    server?.close();
  });

  it("is down when a part can't reach the database, and shows no details", async () => {
    core = { status: "degraded", db: "error", version: "abc", service: "callora-core" };
    const all = await Promise.all(Array.from({ length: 20 }, async () => (await realFetch(`http://127.0.0.1:${server.port}/api/status`)).json()));
    // One round for the twenty: edge, core and io.
    expect(asked).toBe(3);
    const body = all[19];
    expect(body.status).toBe("down");
    expect(body.services.map((s: { service: string; status: string }) => [s.service, s.status])).toEqual([["edge", "ok"], ["core", "down"], ["io", "ok"]]);
    expect(Object.keys(body.services[1]).sort()).toEqual(["error", "latencyMs", "service", "status"]);
    expect(body.services[1].error).toBe("database unavailable");
  });
});

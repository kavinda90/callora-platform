/**
 * CAL-067 — failures with no request: BullMQ jobs and workers, and startup tasks.
 * Each is logged and counted without the error text. Redis and BullMQ are faked.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import express from "express";
import { EventEmitter } from "node:events";
import { join } from "node:path";
import { ROOT } from "./_helpers/crash-guard";

const h = vi.hoisted(() => {
  Object.assign(process.env, {
    NEXTAUTH_SECRET: "test-nextauth-secret-0123456789abcdef",
    VAPI_WEBHOOK_SECRET: "test-vapi-secret",
    REDIS_URL: "redis://127.0.0.1:1",
  });
  delete process.env.SENTRY_DSN;
  return {
    logLines: [] as string[],
    workers: [] as import("node:events").EventEmitter[],
    scheduleFails: false,
    workerFails: false,
  };
});
vi.setConfig({ testTimeout: 30_000 });

const MARKER = "MARKER-worker-9d1";

vi.mock("../shared/src/observability/logger", async () => {
  const { default: pino } = await import("pino");
  const logger = pino({ base: undefined }, { write: (line: string) => void h.logLines.push(line) });
  return { logger, withRequestId: () => logger };
});
vi.mock("bullmq", async () => {
  const { EventEmitter } = await import("node:events");
  class Queue extends EventEmitter {
    add = async () => {
      if (h.scheduleFails) throw new Error("MARKER-worker-9d1 redis://user:pw@host");
      return { id: "job" };
    };
    getRepeatableJobs = async () => [];
    removeRepeatableByKey = async () => true;
  }
  class Worker extends EventEmitter {
    constructor(readonly name: string) {
      super();
      if (h.workerFails) throw new Error("MARKER-worker-9d1 cannot start");
      h.workers.push(this);
    }
  }
  return { Queue, Worker, QueueEvents: Queue, Job: class {}, DelayedError: Error, UnrecoverableError: Error };
});
vi.mock("ioredis", async () => {
  const { EventEmitter } = await import("node:events");
  class Redis extends EventEmitter {
    duplicate = () => new Redis();
  }
  return { Redis, default: Redis };
});

const load = (file: string) => import(/* @vite-ignore */ join(ROOT, "services", file)) as Promise<Record<string, unknown>>;
const reports = () => h.logLines.map((l) => JSON.parse(l)).filter((r) => r.kind);
const tick = () => new Promise((r) => setTimeout(r, 20));

/** Every module that creates workers, and how it starts them. */
async function startAllWorkers(): Promise<void> {
  await load("campaign-service/src/workers/index.ts");
  await load("billing-service/src/workers/index.ts");
  await load("crm-service/src/workers/index.ts");
  await load("notification-service/src/workers/index.ts");
  ((await load("calling-service/src/workers/numbersWorker.ts")).startNumbersWorker as () => void)();
  ((await load("platform-service/src/risk/anomalyWorker.ts")).startAnomalyWorker as () => void)();
}

async function counted(kind: string, route?: string): Promise<number> {
  const { registry } = await import("../shared/src/observability/metrics");
  const metric = await registry.getSingleMetric("callora_errors_total")!.get();
  return metric.values
    .filter((v) => v.labels.kind === kind && (route === undefined || v.labels.route === route))
    .reduce((sum, v) => sum + v.value, 0);
}

beforeEach(() => {
  vi.resetModules();
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  h.logLines.length = 0;
  h.workers.length = 0;
  h.scheduleFails = false;
  h.workerFails = false;
});

describe("BullMQ workers", () => {
  it("logs and counts a failed job and a worker error, for every worker", async () => {
    await startAllWorkers();
    await tick();
    expect(h.workers.length).toBeGreaterThanOrEqual(12);

    for (const worker of h.workers as (EventEmitter & { name: string })[]) {
      h.logLines.length = 0;
      const route = `${worker.name}/send-digest`;
      const jobs = await counted("job", route);
      const errors = await counted("worker");

      // Without an "error" listener, emit("error") would throw here.
      worker.emit("failed", { name: "send-digest", id: "1", data: { to: MARKER } }, new TypeError(`${MARKER} job`));
      worker.emit("error", new Error(`${MARKER} connection`));

      expect(await counted("job", route), worker.name).toBe(jobs + 1);
      expect(await counted("worker"), worker.name).toBe(errors + 1);
      expect(reports().map((r) => r.kind), worker.name).toEqual(["job", "worker"]);
      expect(reports()[0]).toMatchObject({ route, errorName: "TypeError" });
      expect(h.logLines.join("")).not.toContain(MARKER);
    }
  });

  it("only listens, so BullMQ still marks the job failed and retries it", async () => {
    const { watchWorker } = await import("../shared/src/observability/wire");
    const worker = Object.assign(new EventEmitter(), { name: "queue-a" });
    watchWorker(worker, "svc");
    expect(worker.eventNames().sort()).toEqual(["error", "failed"]);

    for (const job of [undefined, { name: `${MARKER} someone@example.com` }, { name: "x".repeat(200) }]) {
      worker.emit("failed", job, new Error("x"));
    }
    expect(reports().map((r) => r.route)).toEqual(["queue-a/unknown", "queue-a/unknown", "queue-a/unknown"]);
    expect(h.logLines.join("")).not.toContain(MARKER);
  });
});

describe("a broken logger or counter", () => {
  // These callers have no request and no caller to catch a throw.
  it("does not make a worker listener or a startup report throw", async () => {
    const { watchWorker, reportError } = await import("../shared/src/observability/wire");
    const { logger } = await import("../shared/src/observability/logger");
    const { errorsCounter } = await import("../shared/src/observability/metrics");
    const down = () => {
      throw new Error("down");
    };
    const log = vi.spyOn(logger, "error").mockImplementation(down);
    const count = vi.spyOn(errorsCounter, "inc").mockImplementation(down);
    const worker = Object.assign(new EventEmitter(), { name: "queue-a" });
    watchWorker(worker, "svc");

    try {
      expect(() => worker.emit("failed", { name: "send" }, new Error("x"))).not.toThrow();
      expect(() => worker.emit("error", new Error("x"))).not.toThrow();
      expect(() => reportError("startup", "svc", new Error("x"))).not.toThrow();
      expect(log).toHaveBeenCalledTimes(3);
    } finally {
      log.mockRestore();
      count.mockRestore();
    }
  });
});

describe("startup tasks", () => {
  it("logs and counts a schedule that fails to install, without the error text", async () => {
    h.scheduleFails = true;
    await startAllWorkers();
    await tick();

    const startup = reports().filter((r) => r.kind === "startup");
    for (const app of ["campaign-service", "billing-service", "notification-service", "platform-service"]) {
      expect(startup.map((r) => r.app), app).toContain(app);
    }
    expect(await counted("startup")).toBe(startup.length);
    expect(h.logLines.join("")).not.toContain(MARKER);
  });

  const started = () => reports().filter((r) => r.kind === "startup").map((r) => r.app);

  /** Import an entry point with listen() stubbed, and wait for the reports it must make, and any others. */
  async function boot(entry: string, expected: number): Promise<void> {
    const proto = express.application as unknown as { listen: unknown };
    const { listen } = proto;
    proto.listen = () => Object.assign(new EventEmitter(), { close: () => undefined });
    const before = { term: process.listeners("SIGTERM"), int: process.listeners("SIGINT") };
    try {
      await import(/* @vite-ignore */ join(ROOT, entry));
      await vi.waitFor(() => expect(started().length).toBeGreaterThanOrEqual(expected), 10_000);
      await new Promise((r) => setTimeout(r, 200));
    } finally {
      proto.listen = listen;
      for (const l of process.listeners("SIGTERM")) if (!before.term.includes(l)) process.off("SIGTERM", l);
      for (const l of process.listeners("SIGINT")) if (!before.int.includes(l)) process.off("SIGINT", l);
    }
  }

  it.each([
    ["bundles/core/src/index.ts", ["campaign-service", "platform-service", "crm-service"]],
    ["bundles/io/src/index.ts", ["calling-service", "billing-service", "notification-service"]],
  ])("%s reports each worker group that fails to boot", async (entry, apps) => {
    h.workerFails = true;
    await boot(entry, apps.length);

    expect(started()).toEqual(apps);
    expect(h.logLines.join("")).not.toContain(MARKER);
  });

  it.each(["billing-service", "crm-service", "notification-service"])(
    "%s reports workers that fail to load",
    async (service) => {
      h.workerFails = true;
      const env = process.env.NODE_ENV;
      process.env.NODE_ENV = "development"; // entry points skip workers under "test"
      try {
        await boot(`services/${service}/src/index.ts`, 1);
      } finally {
        process.env.NODE_ENV = env;
      }
      expect(started()).toEqual([service]);
      expect(h.logLines.join("")).not.toContain(MARKER);
    }
  );
});

import { expect, it, vi } from "vitest";

const made = vi.hoisted(() => new Map<string, any>());
vi.mock("bullmq", () => ({
  Queue: class {
    constructor(name: string, options: unknown) {
      made.set(name, options);
    }
  },
}));
vi.mock("ioredis", () => {
  class Redis {
    on() {
      return this;
    }
  }
  return { default: Redis, Redis };
});

// A kept job keeps its id, and the tick could never queue that step again (CAL-124).
it("cold-send removes a finished job at once", async () => {
  await import("../lib/queue.js");
  expect(made.get("cold-send").defaultJobOptions.removeOnComplete).toBe(true);
});

// A kept failed job keeps its id too; the claim, not a retry, keeps it one email (CAL-169).
it("cold-send tries a job once and drops a failed one", async () => {
  await import("../lib/queue.js");
  expect(made.get("cold-send").defaultJobOptions).toMatchObject({ attempts: 1, removeOnFail: true });
});

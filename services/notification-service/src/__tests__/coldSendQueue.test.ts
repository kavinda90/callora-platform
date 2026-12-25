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

/** CAL-169 — the workers entry point starts the email timer. */
import { expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ start: vi.fn() }));
vi.mock("bullmq", () => ({
  Worker: class {
    name = "w";
    on() {
      return this;
    }
    async close() {}
  },
  Queue: class {
    async add() {}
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
vi.mock("../workers/emailSweep.js", () => ({ startEmailSweep: h.start }));

it("starts the email timer once", async () => {
  await import("../workers/index.js");
  expect(h.start).toHaveBeenCalledTimes(1);
});

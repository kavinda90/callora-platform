/**
 * CAL-037 — what the installed BullMQ says about a job's options, without Redis.
 * Loaded past `vi.mock("bullmq")`, so a route test can check the options it caught.
 */
import { createRequire } from "node:module";
import type { JobsOptions } from "bullmq";

interface RealJob {
  validateOptions(jobData: { data: string }): void;
}

const { Job } = createRequire(__filename)("bullmq") as {
  Job: new (queue: object, name: string, data: unknown, opts: JobsOptions) => RealJob;
};

const queue = { opts: {}, keys: {}, toKey: (type: string) => `bull:test:${type}`, qualifiedName: "bull:test" };

/** Throws BullMQ's own error if a job with these options would never be queued. */
export function acceptedByBullMQ(opts: JobsOptions): true {
  new Job(queue, "job", {}, opts).validateOptions({ data: "{}" });
  return true;
}

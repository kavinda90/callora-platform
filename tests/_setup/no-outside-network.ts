/**
 * Vitest setup file, used by the root config and every service config: see
 * `network-guard.cjs`. A blocked attempt fails the test it happened in, also
 * when the code under test swallowed the error.
 */
import { createRequire } from "node:module";
import { afterAll, afterEach } from "vitest";

// createRequire, so that the whole process shares one copy with `--require`.
const guard = createRequire(__filename)("./network-guard.cjs") as {
  own(): void;
  take(): string[];
  PREFIX: string;
};

// Each test file reads only its own attempts, also in a run started by a test.
guard.own();

function failOnAttempts(): void {
  const attempts = guard.take();
  if (attempts.length > 0) {
    throw new Error(`${guard.PREFIX}: ${attempts.join(", ")}`);
  }
}

afterEach(failOnAttempts);
afterAll(async () => {
  // For work a test started and didn't wait for.
  await new Promise((resolve) => setImmediate(resolve));
  failOnAttempts();
});

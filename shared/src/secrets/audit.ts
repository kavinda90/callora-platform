// KeyAccessLog audit writer.
//
// Audit must never break or delay a secret fetch: the write is fire-and-forget,
// and one row is written at a time, so that a write that hangs (a locked table)
// holds one database connection and not all of them (CAL-079).
// Nothing here takes a secret value or an exception message, so neither can
// reach the row or a log line.

import type { Prisma } from "../prisma/generated/index.js";
import prisma from "../prisma/index.js";
import { logger } from "../observability/logger.js";
import { keyAccessLogWriteFailuresCounter } from "../observability/metrics.js";

export type SecretConsumer =
  | "auth-service"
  | "billing-service"
  | "calling-service"
  | "campaign-service"
  | "crm-service"
  | "lead-service"
  | "notification-service"
  | "platform-service";

export type KeyAccessErrorCode = "NOT_FOUND" | "DECRYPT_FAILED" | "BACKEND_ERROR";

interface KeyAccessEntry {
  service: SecretConsumer;
  keyName: string;
  backend: string;
  errorCode: KeyAccessErrorCode | null;
}

interface Waiting {
  entry: KeyAccessEntry;
  fetchedAt: Date;
  /** Gives the entry's place in its window back, so that the next read tries again. */
  forget: () => void;
}

const WINDOW_MS = 10 * 60 * 1000;
/** Far more than there are service and key names; only a write that hangs fills it. */
const MAX_WAITING = 200;
/** After this a write is reported as stuck. It keeps its place: a second one would hold another connection. */
const SLOW_WRITE_MS = 60 * 1000;
const FAILURE_LOG_INTERVAL_MS = 60 * 1000;

// Last row per service, key and outcome, in this process. It is never evicted:
// it stays small only because service and key names are constants in code.
// A key name must never come from a request.
// Times are from performance.now(), which can't go back when the server's clock does.
const windows = new Map<string, { at: number }>();

let waiting: Waiting[] = [];
let writing = false;

let unloggedFailures = 0;
let lastFailureLogAt: number | undefined;

/** Fire and forget. Never throws. errorCode null means success. */
export function recordKeyAccess(entry: KeyAccessEntry): void {
  const id = `${entry.service}|${entry.keyName}|${entry.errorCode ?? "OK"}`;
  const now = performance.now();
  const last = windows.get(id);
  if (last && now - last.at < WINDOW_MS) return;

  // Set before the write starts, so concurrent reads produce one row.
  const mine = { at: now };
  windows.set(id, mine);

  const next: Waiting = {
    entry,
    fetchedAt: new Date(),
    // A failed write does not count towards the window.
    forget: () => {
      if (windows.get(id) === mine) windows.delete(id);
    },
  };
  if (waiting.length >= MAX_WAITING) {
    next.forget();
    reportWriteFailure(entry, new KeyAccessQueueFull());
    return;
  }
  waiting.push(next);
  if (!writing) void writeWaiting(waiting);
}

class KeyAccessWriteStuck extends Error {
  name = "KeyAccessWriteStuck";
}

class KeyAccessQueueFull extends Error {
  name = "KeyAccessQueueFull";
}

/** Never rejects. Keeps to its own list: a test's reset starts a new one. */
async function writeWaiting(queue: Waiting[]): Promise<void> {
  writing = true;
  for (let next = queue.shift(); next; next = queue.shift()) {
    const { entry } = next;
    const slow = setInterval(() => reportWriteFailure(entry, new KeyAccessWriteStuck()), SLOW_WRITE_MS);
    slow.unref();
    try {
      await writeKeyAccess(next.entry, next.fetchedAt);
    } catch (err: unknown) {
      next.forget();
      reportWriteFailure(next.entry, err);
    } finally {
      clearInterval(slow);
    }
  }
  if (queue === waiting) writing = false;
}

async function writeKeyAccess(entry: KeyAccessEntry, fetchedAt: Date): Promise<void> {
  // Typed against the generated client: a field the model lacks fails the build.
  const data: Prisma.KeyAccessLogUncheckedCreateInput = {
    service: entry.service,
    keyName: entry.keyName,
    // The time of the read: the row may have waited for the one before it.
    fetchedAt,
    success: entry.errorCode === null,
    backend: entry.backend,
    errorCode: entry.errorCode,
  };
  await prisma.keyAccessLog.create({ data });
}

function reportWriteFailure(entry: KeyAccessEntry, err: unknown): void {
  try {
    keyAccessLogWriteFailuresCounter.inc();
    unloggedFailures += 1;

    const now = performance.now();
    if (lastFailureLogAt !== undefined && now - lastFailureLogAt < FAILURE_LOG_INTERVAL_MS) {
      return;
    }
    lastFailureLogAt = now;
    const failures = unloggedFailures;
    unloggedFailures = 0;

    // Name and Prisma code only: the message or object could hold a connection string.
    const errorName = err instanceof Error ? err.name : "UnknownError";
    const code =
      typeof err === "object" && err !== null && "code" in err ? err.code : undefined;
    const errorCode = typeof code === "string" && /^P\d{4}$/.test(code) ? code : undefined;

    logger.error(
      {
        keyName: entry.keyName,
        callerService: entry.service,
        failures,
        errorName,
        errorCode,
      },
      "failed to write KeyAccessLog",
    );
  } catch {
    // Reporting must not turn into an unhandled rejection.
  }
}

/** Internal: for tests only. */
export function _resetKeyAccessRecorderForTesting(): void {
  windows.clear();
  waiting = [];
  writing = false;
  unloggedFailures = 0;
  lastFailureLogAt = undefined;
}

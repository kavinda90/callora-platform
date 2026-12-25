// KeyAccessLog audit writer.
//
// Audit must never break or delay a secret fetch: the write is fire-and-forget.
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

const WINDOW_MS = 10 * 60 * 1000;
const FAILURE_LOG_INTERVAL_MS = 60 * 1000;

// Last row per service, key and outcome, in this process. It is never evicted:
// it stays small only because service and key names are constants in code.
// A key name must never come from a request.
const windows = new Map<string, { at: number }>();

let unloggedFailures = 0;
let lastFailureLogAt: number | undefined;

/** Fire and forget. Never throws. errorCode null means success. */
export function recordKeyAccess(entry: KeyAccessEntry): void {
  const id = `${entry.service}|${entry.keyName}|${entry.errorCode ?? "OK"}`;
  const now = Date.now();
  const last = windows.get(id);
  if (last && now - last.at < WINDOW_MS) return;

  // Set before the write starts, so concurrent reads produce one row.
  const mine = { at: now };
  windows.set(id, mine);

  // writeKeyAccess is async, so a synchronous throw inside it is a rejection too.
  void writeKeyAccess(entry).catch((err: unknown) => {
    // A failed write does not count towards the window.
    if (windows.get(id) === mine) windows.delete(id);
    reportWriteFailure(entry, err);
  });
}

async function writeKeyAccess(entry: KeyAccessEntry): Promise<void> {
  // Typed against the generated client: a field the model lacks fails the build.
  const data: Prisma.KeyAccessLogUncheckedCreateInput = {
    service: entry.service,
    keyName: entry.keyName,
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

    const now = Date.now();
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
  unloggedFailures = 0;
  lastFailureLogAt = undefined;
}

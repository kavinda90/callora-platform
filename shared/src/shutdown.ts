/**
 * CAL-081 — clean shutdown for every process that has a BullMQ worker.
 *
 * `watchWorker` and `guardApp` register the workers and the server, so entry
 * points need no handler of their own. On SIGTERM or SIGINT:
 *   0 s   `stopping` aborts (loops start no new recipient); server and workers close
 *   12 s  `giveUp` aborts (a pending vendor request is cut and counts as unknown)
 *   20 s  at the latest: flush Sentry (2 s at most) and exit 0
 */
import { logger } from "./observability/logger.js";
import { closeSentry } from "./observability/sentry.js";

const GIVE_UP_MS = 12_000;
const EXIT_MS = 20_000;
const FLUSH_MS = 2_000;
const IDLE_SWEEP_MS = 250;

export interface ClosableWorker {
  close(): Promise<unknown>;
}

export interface ClosableServer {
  close(callback: (err?: Error) => void): unknown;
  closeIdleConnections?(): void;
}

export interface ShutdownDeps {
  enabled: boolean;
  onSignal(signal: "SIGTERM" | "SIGINT", listener: () => void): void;
  flush(timeoutMs: number): Promise<unknown>;
  exit(code: number): void;
}

export function createShutdown(deps: ShutdownDeps) {
  const stopping = new AbortController();
  const giveUp = new AbortController();
  const workers = new Set<ClosableWorker>();
  const servers = new Set<ClosableServer>();
  let installed = false;

  const failed = (what: string) => (err: unknown) =>
    logger.error({ what, errorName: (err as Error | undefined)?.name }, "[callora] shutdown: close failed");

  const closeServer = (server: ClosableServer) =>
    new Promise<void>((resolve) => {
      // An error here only says that it was not listening.
      server.close(() => resolve());
      server.closeIdleConnections?.();
    });

  async function exit(): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      deps.flush(FLUSH_MS).catch(failed("sentry")),
      new Promise((resolve) => (timer = setTimeout(resolve, FLUSH_MS))),
    ]);
    clearTimeout(timer);
    deps.exit(0);
  }

  function begin(signal: string): void {
    if (stopping.signal.aborted) return;
    logger.info({ signal }, "[callora] shutting down");
    stopping.abort();
    let exiting = false;
    const finish = () => {
      if (exiting) return;
      exiting = true;
      clearTimeout(cut);
      clearTimeout(deadline);
      clearInterval(idle);
      void exit();
    };
    const cut = setTimeout(() => giveUp.abort(), GIVE_UP_MS);
    const deadline = setTimeout(finish, EXIT_MS);
    // A connection that was busy at the start becomes idle later.
    const idle = setInterval(() => servers.forEach((s) => s.closeIdleConnections?.()), IDLE_SWEEP_MS);
    void Promise.all([
      ...[...servers].map((s) => closeServer(s).catch(failed("server"))),
      ...[...workers].map((w) => Promise.resolve().then(() => w.close()).catch(failed("worker"))),
    ]).then(finish);
  }

  return {
    stopping: stopping.signal,
    giveUp: giveUp.signal,
    trackServer(server: ClosableServer): void {
      servers.add(server);
    },
    trackWorker(worker: ClosableWorker): void {
      workers.add(worker);
      if (installed || !deps.enabled) return;
      installed = true;
      deps.onSignal("SIGTERM", () => begin("SIGTERM"));
      deps.onSignal("SIGINT", () => begin("SIGINT"));
    },
  };
}

const shutdown = createShutdown({
  // Tests create workers, and must not have their runner's signals taken.
  enabled: process.env.NODE_ENV !== "test",
  onSignal: (signal, listener) => void process.on(signal, listener),
  // Looked up when used: tests replace the Sentry module.
  flush: (timeoutMs) => closeSentry(timeoutMs),
  exit: (code) => process.exit(code),
});

export const stopping: AbortSignal = shutdown.stopping;
export const giveUp: AbortSignal = shutdown.giveUp;
export const { trackWorker, trackServer } = shutdown;

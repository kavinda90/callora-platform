/**
 * Standard /health endpoint helper used by every Callora service.
 *
 * Response shape:
 *   {
 *     status:  "ok" | "degraded",
 *     uptime:  <seconds since process start>,
 *     db:      "ok" | "error" | "skipped",
 *     queue:   "ok" | "error" | "skipped",
 *     version: <git sha or pkg version>,
 *     service: <service name>
 *   }
 *
 * Always returns HTTP 200 — content of `status` is the readiness signal.
 * The development `docker-compose.yml` reads it. In the live setup Docker only asks
 * for the 200, so that a database outage doesn't mark the containers unhealthy;
 * the public status page reads the body (CAL-317).
 */

export interface HealthHandlerOptions {
  serviceName: string;
  version?: string;
  pingDb?: () => Promise<unknown>;
  pingQueue?: () => Promise<unknown>;
}

export interface HealthBody {
  status: "ok" | "degraded";
  uptime: number;
  db: "ok" | "error" | "skipped";
  queue: "ok" | "error" | "skipped";
  version: string;
  service: string;
}

/** A database that can't be reached may answer nothing for a long time. */
const PING_MS = 1_800;

/** Prisma doesn't cancel a check that nobody waits for any more, so there is one at a time. */
const running = new WeakMap<() => Promise<unknown>, Promise<unknown>>();
/** One on a dead connection may never end. */
const FORGET_MS = 15_000;

function shared(run: () => Promise<unknown>): Promise<unknown> {
  const other = running.get(run);
  if (other) return other;
  // A query of Prisma's starts when something waits for it: here, once.
  const check = Promise.resolve(run());
  const forget = () => {
    clearTimeout(timer);
    if (running.get(run) === check) running.delete(run);
  };
  const timer = setTimeout(forget, FORGET_MS);
  timer.unref?.();
  running.set(run, check);
  check.then(forget, forget);
  return check;
}

async function ping(run?: () => Promise<unknown>): Promise<"ok" | "error" | "skipped"> {
  if (!run) return "skipped";
  let timer: NodeJS.Timeout | undefined;
  try {
    const late = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("no answer")), PING_MS);
    });
    await Promise.race([shared(run), late]);
    return "ok";
  } catch {
    return "error";
  } finally {
    clearTimeout(timer);
  }
}

export async function buildHealthBody(
  opts: HealthHandlerOptions
): Promise<HealthBody> {
  const version =
    opts.version || process.env.GIT_SHA || process.env.npm_package_version || "unknown";

  const [db, queue] = await Promise.all([ping(opts.pingDb), ping(opts.pingQueue)]);

  const status: "ok" | "degraded" =
    db === "error" || queue === "error" ? "degraded" : "ok";

  return {
    status,
    uptime: Math.round(process.uptime()),
    db,
    queue,
    version,
    service: opts.serviceName,
  };
}

/**
 * Express handler factory. Mount with:
 *   app.get("/health", makeHealthHandler({ serviceName, pingDb, pingQueue }))
 */
export function makeHealthHandler(opts: HealthHandlerOptions) {
  return async (_req: unknown, res: any) => {
    const body = await buildHealthBody(opts);
    res.status(200).json(body);
  };
}

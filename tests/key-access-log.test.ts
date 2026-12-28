/**
 * CAL-062: every vendor-key fetch leaves a KeyAccessLog row.
 *
 * Runs the real shared/src/secrets code with Prisma and the logger mocked.
 * Numbers in the describe names are the acceptance criteria in
 * docs/plans/CAL-062-key-access-log.md. The real-schema check is
 * tests/integration/key-access-log.check.mjs.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { randomBytes } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const db = vi.hoisted(() => ({
  create: vi.fn(),
  findUnique: vi.fn(),
  client: {} as Record<string, unknown>,
}));
const log = vi.hoisted(() => ({
  error: vi.fn(),
  warn: vi.fn(),
  info: vi.fn(),
  debug: vi.fn(),
}));

vi.mock("../shared/src/prisma/index", () => ({ default: db.client }));
vi.mock("../shared/src/observability/logger", () => ({ logger: log }));

import {
  _resetBackendForTesting,
  clearCache,
  decryptSecret,
  encryptSecret,
  EnvSecretBackend,
  getSecret,
  getSecretSync,
} from "../shared/src/secrets/index";
import { SecretDecryptError } from "../shared/src/secrets/backend";
import {
  keyAccessLogWriteFailuresCounter,
  registry,
} from "../shared/src/observability/metrics";

const KEY = "CAL062_UNIT_KEY";
const OTHER_KEY = "CAL062_UNIT_OTHER_KEY";
const VALUE = "sk_live_cal062_unit_value_9f3a1c";
/** Shaped like a connection string holding a key. Must never reach a row or a log. */
const MARKER = "postgresql://callora:sk_live_MARKER62@db.internal:5432/callora";
const WINDOW = 10 * 60 * 1000;
const MINUTE = 60 * 1000;

const ENCRYPTION_KEY = randomBytes(32).toString("base64");
const originalEnv = { ...process.env };
const consoleSpies = (["log", "info", "warn", "error", "debug"] as const).map((m) =>
  vi.spyOn(console, m),
);
const unhandled: unknown[] = [];
const onUnhandled = (reason: unknown) => void unhandled.push(reason);

function useBackend(name: "env" | "db" | "aws"): void {
  process.env.SECRETS_BACKEND = name;
  _resetBackendForTesting();
}

/** Let fire-and-forget writes and their rejection handlers finish. */
async function settle(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

/** Fake the clock only, so that settle() still works. */
function fakeClock(): void {
  vi.useFakeTimers({ toFake: ["Date", "performance", "setInterval", "clearInterval"] });
  vi.setSystemTime(new Date("2026-12-25T00:00:00Z"));
}
/** Both clocks go on, as they do when time passes. */
const advance = (ms: number) => vi.advanceTimersByTime(ms);

/** The rows written, without the time of the read, which must always be there. */
const rows = () =>
  db.create.mock.calls.map((c) => {
    const { fetchedAt, ...rest } = (c[0] as { data: Record<string, unknown> }).data;
    expect(fetchedAt).toBeInstanceOf(Date);
    return rest;
  });
const row = (service: string, keyName: string, errorCode: string | null, backend = "db") => ({
  service,
  keyName,
  success: errorCode === null,
  backend,
  errorCode,
});

/** Everything handed to the database, the logger or the console. */
function everythingWritten(): string {
  const calls = [
    ...db.create.mock.calls,
    ...Object.values(log).flatMap((f) => f.mock.calls),
    ...consoleSpies.flatMap((s) => s.mock.calls),
  ];
  return JSON.stringify(calls, (_k, v: unknown) =>
    v instanceof Error ? { ...v, name: v.name, message: v.message, stack: v.stack } : v,
  );
}

async function failureCount(): Promise<number> {
  return (await keyAccessLogWriteFailuresCounter.get()).values[0]?.value ?? 0;
}

async function caught(p: Promise<unknown>): Promise<unknown> {
  try {
    await p;
  } catch (err) {
    return err;
  }
  throw new Error("expected a rejection");
}
function thrown(fn: () => unknown): unknown {
  try {
    fn();
  } catch (err) {
    return err;
  }
  throw new Error("expected a throw");
}

const stored = (value = VALUE) => ({ key: KEY, valueEncrypted: encryptSecret(value) });

beforeEach(() => {
  process.env.SECRETS_ENCRYPTION_KEY = ENCRYPTION_KEY;
  delete process.env[KEY];
  delete process.env[OTHER_KEY];
  db.create.mockReset().mockResolvedValue({});
  db.findUnique.mockReset().mockResolvedValue(null);
  db.client.platformSecret = { findUnique: db.findUnique };
  db.client.keyAccessLog = { create: db.create };
  Object.values(log).forEach((f) => f.mockReset());
  consoleSpies.forEach((s) => s.mockClear());
  unhandled.length = 0;
  process.on("unhandledRejection", onUnhandled);
  useBackend("db");
});

afterEach(async () => {
  await settle();
  process.off("unhandledRejection", onUnhandled);
  vi.useRealTimers();
  expect(unhandled).toEqual([]);
});

afterAll(() => {
  process.env = originalEnv;
  consoleSpies.forEach((s) => s.mockRestore());
});

describe("[1] a successful fetch", () => {
  it("leaves one row with exactly these fields and no part of the value", async () => {
    db.findUnique.mockResolvedValue(stored());
    await expect(getSecret(KEY, "lead-service")).resolves.toBe(VALUE);
    await settle();
    expect(rows()).toStrictEqual([row("lead-service", KEY, null)]);
    expect(everythingWritten()).not.toContain(VALUE.slice(-12));
  });

  it("records the configured backend, env", async () => {
    useBackend("env");
    process.env[KEY] = VALUE;
    await getSecret(KEY, "billing-service");
    expect(rows()).toStrictEqual([row("billing-service", KEY, null, "env")]);
  });

  it("says db when the db backend fell back to the environment", async () => {
    process.env[KEY] = VALUE;
    await getSecret(KEY, "calling-service");
    expect(rows()).toStrictEqual([row("calling-service", KEY, null)]);
  });

  it("is recorded on the sync path", () => {
    useBackend("env");
    process.env[KEY] = VALUE;
    expect(getSecretSync(KEY, "platform-service")).toBe(VALUE);
    expect(rows()).toStrictEqual([row("platform-service", KEY, null, "env")]);
  });
});

describe("[2, 3] a failed fetch is classified by the error's class", () => {
  async function expectFailure(
    keyName: string,
    errorCode: string,
    backend = "db",
  ): Promise<unknown> {
    const err = await caught(getSecret(keyName, "lead-service"));
    await settle();
    expect(rows()).toStrictEqual([row("lead-service", keyName, errorCode, backend)]);
    return err;
  }

  it("unset key on the db backend: NOT_FOUND, same message", async () => {
    const err = await expectFailure(KEY, "NOT_FOUND");
    expect((err as Error).message).toBe(`Secret "${KEY}" not found in backend "db"`);
  });

  it("unset key on the env backend: NOT_FOUND", async () => {
    useBackend("env");
    const err = await expectFailure(KEY, "NOT_FOUND", "env");
    expect((err as Error).message).toBe(`Secret "${KEY}" not found in backend "env"`);
  });

  it("unset bootstrap key on the db backend: NOT_FOUND", async () => {
    delete process.env.PLATFORM_JWT_SECRET;
    await expectFailure("PLATFORM_JWT_SECRET", "NOT_FOUND");
  });

  it("a key of 64 hex characters works like a base64 one", () => {
    process.env.SECRETS_ENCRYPTION_KEY = randomBytes(32).toString("hex");
    expect(decryptSecret(encryptSecret(VALUE))).toBe(VALUE);
  });

  const undecryptable: Array<[string, () => string]> = [
    ["a tampered ciphertext", () => randomBytes(48).toString("base64")],
    ["a payload that is too short", () => "AAAA"],
    [
      "a wrong SECRETS_ENCRYPTION_KEY",
      () => {
        const enc = encryptSecret(VALUE);
        process.env.SECRETS_ENCRYPTION_KEY = randomBytes(32).toString("base64");
        return enc;
      },
    ],
    [
      "a missing SECRETS_ENCRYPTION_KEY",
      () => {
        const enc = encryptSecret(VALUE);
        delete process.env.SECRETS_ENCRYPTION_KEY;
        return enc;
      },
    ],
    [
      "a short SECRETS_ENCRYPTION_KEY",
      () => {
        const enc = encryptSecret(VALUE);
        process.env.SECRETS_ENCRYPTION_KEY = randomBytes(16).toString("base64");
        return enc;
      },
    ],
  ];

  it.each(undecryptable)("%s: DECRYPT_FAILED, same message", async (_label, make) => {
    const valueEncrypted = make();
    db.findUnique.mockResolvedValue({ key: KEY, valueEncrypted });
    const original = thrown(() => decryptSecret(valueEncrypted)) as Error;
    const err = await expectFailure(KEY, "DECRYPT_FAILED");
    expect(err).toBeInstanceOf(SecretDecryptError);
    expect((err as Error).message).toBe(original.message);
  });

  const prismaError = Object.assign(new Error(`Can't reach database at ${MARKER}`), {
    name: "PrismaClientKnownRequestError",
    code: "P1001",
    meta: { target: MARKER },
  });
  const backendErrors: Array<[string, unknown]> = [
    ["a Prisma error", prismaError],
    ["a thrown string", `boom ${MARKER}`],
    ["a thrown undefined", undefined],
    ["an Error whose text says not found", new Error(`Secret "x" not found ${MARKER}`)],
    ["an Error whose text says decrypt", new Error(`Unable to decrypt ${MARKER}`)],
    [
      "an Error that only borrows a secret error's name",
      Object.assign(new Error(MARKER), { name: "SecretNotFoundError" }),
    ],
  ];

  it.each(backendErrors)("%s: BACKEND_ERROR, rethrown untouched", async (_label, error) => {
    db.findUnique.mockRejectedValue(error);
    const err = await expectFailure(KEY, "BACKEND_ERROR");
    expect(err).toBe(error);
    expect(everythingWritten()).not.toContain("MARKER62");
  });

  it("the aws stub: BACKEND_ERROR, backend aws", async () => {
    useBackend("aws");
    await expectFailure(KEY, "BACKEND_ERROR", "aws");
  });

  const syncCases: Array<[string, "env" | "db" | "aws", string]> = [
    ["an unset key", "env", "NOT_FOUND"],
    ["a non-bootstrap key on db", "db", "BACKEND_ERROR"],
    ["the aws stub", "aws", "BACKEND_ERROR"],
  ];

  it.each(syncCases)("sync, %s", (_label, backend, errorCode) => {
    useBackend(backend);
    expect(() => getSecretSync(KEY, "auth-service")).toThrow();
    expect(rows()).toStrictEqual([row("auth-service", KEY, errorCode, backend)]);
  });

  it("sync, an unset bootstrap key on db: NOT_FOUND", () => {
    delete process.env.PLATFORM_JWT_SECRET;
    expect(() => getSecretSync("PLATFORM_JWT_SECRET", "platform-service")).toThrow();
    expect(rows()).toStrictEqual([
      row("platform-service", "PLATFORM_JWT_SECRET", "NOT_FOUND"),
    ]);
  });

  it.each([
    ["DECRYPT_FAILED", new SecretDecryptError(MARKER)],
    ["BACKEND_ERROR", new Error(MARKER)],
  ])("sync, %s from the error's class, without its text", (errorCode, error) => {
    useBackend("env");
    const spy = vi.spyOn(EnvSecretBackend.prototype, "getSecretSync").mockImplementation(() => {
      throw error;
    });
    try {
      expect(thrown(() => getSecretSync(KEY, "lead-service"))).toBe(error);
      expect(rows()).toStrictEqual([row("lead-service", KEY, errorCode, "env")]);
      expect(everythingWritten()).not.toContain("MARKER62");
    } finally {
      spy.mockRestore();
    }
  });
});

describe("[4] the service is the one the caller names", () => {
  it("ignores the SERVICE_NAME environment variable", async () => {
    process.env.SERVICE_NAME = "crm-service";
    process.env[KEY] = VALUE;
    try {
      await getSecret(KEY, "lead-service");
      expect(rows()).toStrictEqual([row("lead-service", KEY, null)]);
    } finally {
      delete process.env.SERVICE_NAME;
    }
  });

  it("the name of the service has no default", () => {
    expect([getSecret.length, getSecretSync.length]).toEqual([2, 2]);
  });

  it("shared/src/secrets never reads it", () => {
    const dir = join(__dirname, "..", "shared", "src", "secrets");
    const files = readdirSync(dir, { recursive: true, encoding: "utf8" }).filter((f) =>
      f.endsWith(".ts"),
    );
    expect(files).toContain("audit.ts");
    for (const file of files) {
      expect(readFileSync(join(dir, file), "utf8"), file).not.toMatch(/SERVICE_NAME/);
    }
  });
});

describe("[5] cached and shared reads are recorded per service", () => {
  it("a second service served from the cache gets its own row", async () => {
    db.findUnique.mockResolvedValue(stored());
    await getSecret(KEY, "lead-service");
    await expect(getSecret(KEY, "campaign-service")).resolves.toBe(VALUE);
    expect(db.findUnique).toHaveBeenCalledTimes(1);
    expect(rows()).toStrictEqual([
      row("lead-service", KEY, null),
      row("campaign-service", KEY, null),
    ]);
  });

  it("two services reading at once share one backend read and get a row each", async () => {
    db.findUnique.mockResolvedValue(stored());
    await Promise.all([getSecret(KEY, "lead-service"), getSecret(KEY, "campaign-service")]);
    expect(db.findUnique).toHaveBeenCalledTimes(1);
    expect(rows()).toStrictEqual([
      row("lead-service", KEY, null),
      row("campaign-service", KEY, null),
    ]);
  });

  it("two services sharing a failing read get a failure row each", async () => {
    await Promise.allSettled([getSecret(KEY, "lead-service"), getSecret(KEY, "crm-service")]);
    expect(db.findUnique).toHaveBeenCalledTimes(1);
    expect(rows()).toStrictEqual([
      row("lead-service", KEY, "NOT_FOUND"),
      row("crm-service", KEY, "NOT_FOUND"),
    ]);
  });

  it("one service reading many times at once gets one row", async () => {
    db.findUnique.mockResolvedValue(stored());
    await Promise.all(Array.from({ length: 20 }, () => getSecret(KEY, "lead-service")));
    expect(rows()).toHaveLength(1);
  });

  it("a cached sync read by a second service is recorded", async () => {
    db.findUnique.mockResolvedValue(stored());
    await getSecret(KEY, "lead-service");
    expect(getSecretSync(KEY, "billing-service")).toBe(VALUE);
    await settle();
    expect(rows()).toStrictEqual([
      row("lead-service", KEY, null),
      row("billing-service", KEY, null),
    ]);
  });
});

describe("[6] one row per service, key and outcome in each 10-minute window", () => {
  beforeEach(fakeClock);

  async function read(service: "lead-service" | "crm-service" = "lead-service", key = KEY) {
    await getSecret(key, service).catch(() => undefined);
    await settle();
  }

  it("100 reads leave one row", async () => {
    process.env[KEY] = VALUE;
    for (let i = 0; i < 100; i++) await read();
    expect(rows()).toHaveLength(1);
  });

  it("the window ends at exactly 10 minutes after the row, not after the last read", async () => {
    process.env[KEY] = VALUE;
    await read();
    advance(WINDOW / 2);
    await read();
    advance(WINDOW / 2 - 1);
    await read();
    expect(rows()).toHaveLength(1);
    advance(1);
    await read();
    expect(rows()).toHaveLength(2);
    await read();
    expect(rows()).toHaveLength(2);
  });

  it("repeated failures with one code leave one row per window", async () => {
    for (let i = 0; i < 100; i++) await read();
    expect(rows()).toStrictEqual([row("lead-service", KEY, "NOT_FOUND")]);
    advance(WINDOW - 1);
    await read();
    expect(rows()).toHaveLength(1);
    advance(1);
    await read();
    expect(rows()).toHaveLength(2);
  });

  it("success, failure, success in one window leaves two rows", async () => {
    process.env[KEY] = VALUE;
    await read();
    delete process.env[KEY];
    clearCache();
    await read();
    process.env[KEY] = VALUE;
    await read();
    expect(rows()).toStrictEqual([
      row("lead-service", KEY, null),
      row("lead-service", KEY, "NOT_FOUND"),
    ]);
  });

  it("the first success after a failure is recorded at once", async () => {
    await read();
    process.env[KEY] = VALUE;
    await read();
    expect(rows()).toStrictEqual([
      row("lead-service", KEY, "NOT_FOUND"),
      row("lead-service", KEY, null),
    ]);
  });

  it("a failure with a different code is recorded at once", async () => {
    await read();
    db.findUnique.mockRejectedValue(new Error("down"));
    await read();
    expect(rows()).toStrictEqual([
      row("lead-service", KEY, "NOT_FOUND"),
      row("lead-service", KEY, "BACKEND_ERROR"),
    ]);
  });

  it("each service and each key has its own window", async () => {
    process.env[KEY] = VALUE;
    process.env[OTHER_KEY] = VALUE;
    await read("lead-service", KEY);
    await read("lead-service", OTHER_KEY);
    await read("crm-service", KEY);
    expect(rows()).toStrictEqual([
      row("lead-service", KEY, null),
      row("lead-service", OTHER_KEY, null),
      row("crm-service", KEY, null),
    ]);
  });

  it("clearing the secrets cache does not reset the window", async () => {
    process.env[KEY] = VALUE;
    await read();
    clearCache();
    await read();
    expect(rows()).toHaveLength(1);
  });

  it("the test reset does", async () => {
    process.env[KEY] = VALUE;
    await read();
    _resetBackendForTesting();
    await read();
    expect(rows()).toHaveLength(2);
  });
});

const brokenWrites: Array<[string, () => void]> = [
  ["rejects", () => db.create.mockRejectedValue(new Error(MARKER))],
  [
    "throws synchronously",
    () =>
      db.create.mockImplementation(() => {
        throw new Error(MARKER);
      }),
  ],
  ["never settles", () => db.create.mockImplementation(() => new Promise(() => undefined))],
  ["has no delegate", () => (db.client.keyAccessLog = undefined)],
];

describe("[7] the fetch does not depend on the audit write", () => {
  describe.each(brokenWrites)("when the write %s", (_label, breakWrites) => {
    // A block body: a returned mock would be run by vitest as the cleanup hook.
    beforeEach(() => {
      breakWrites();
    });

    it("returns the value", async () => {
      process.env[KEY] = VALUE;
      await expect(getSecret(KEY, "lead-service")).resolves.toBe(VALUE);
    });

    it("returns the fetch's own error", async () => {
      const error = new Error("vault down");
      db.findUnique.mockRejectedValue(error);
      await expect(getSecret(KEY, "lead-service")).rejects.toBe(error);
    });

    it("returns the value on the sync path", () => {
      useBackend("env");
      breakWrites();
      process.env[KEY] = VALUE;
      expect(getSecretSync(KEY, "lead-service")).toBe(VALUE);
    });

    it("throws the fetch's own error on the sync path", () => {
      useBackend("env");
      breakWrites();
      expect(() => getSecretSync(KEY, "lead-service")).toThrow(
        `Secret "${KEY}" not found in backend "env"`,
      );
    });
  });

  it("a logger that throws does not become an unhandled rejection", async () => {
    process.env[KEY] = VALUE;
    db.create.mockRejectedValue(new Error("down"));
    log.error.mockImplementation(() => {
      throw new Error("logger broke");
    });
    await expect(getSecret(KEY, "lead-service")).resolves.toBe(VALUE);
    await settle();
    expect(unhandled).toEqual([]);
  });
});

describe("[8, 9] failed writes are retried, counted and logged", () => {
  beforeEach(() => {
    fakeClock();
    process.env[KEY] = VALUE;
  });

  async function read(): Promise<void> {
    await getSecret(KEY, "lead-service");
    await settle();
  }

  it.each(brokenWrites.filter(([label]) => label !== "never settles"))(
    "when the write %s: the next read tries again, and each failure is counted",
    async (_label, breakWrites) => {
      breakWrites();
      const before = await failureCount();
      await read();
      expect(await failureCount()).toBe(before + 1);
      await read();
      await read();
      expect(await failureCount()).toBe(before + 3);
      expect(log.error).toHaveBeenCalledTimes(1);

      // Writes work again: the row is written, and only now does the window apply.
      db.client.keyAccessLog = { create: db.create };
      db.create.mockReset().mockResolvedValue({});
      await read();
      await read();
      expect(rows()).toStrictEqual([row("lead-service", KEY, null)]);
      expect(await failureCount()).toBe(before + 3);
    },
  );

  it("a hung write keeps its place, and no second one is started", async () => {
    db.create.mockImplementation(() => new Promise(() => undefined));
    const before = await failureCount();
    await read();
    await read();
    expect(db.create).toHaveBeenCalledTimes(1);
    // One write at a time: the next row waits, and no second connection is used.
    advance(WINDOW);
    await read();
    expect(db.create).toHaveBeenCalledTimes(1);
    // Only the minutes it is stuck are counted, not the row that waits.
    expect(await failureCount()).toBe(before + WINDOW / MINUTE);
  });

  it("a write that is stuck is counted and logged every minute, and never again once it is done", async () => {
    let finish!: () => void;
    db.create.mockImplementationOnce(() => new Promise((resolve) => (finish = () => resolve({}))));
    const before = await failureCount();
    await read();
    advance(MINUTE - 1);
    expect(await failureCount()).toBe(before);
    advance(1);
    expect(await failureCount()).toBe(before + 1);
    expect(log.error.mock.calls[0][0]).toMatchObject({ errorName: "KeyAccessWriteStuck", keyName: KEY });
    advance(MINUTE);
    expect(log.error).toHaveBeenCalledTimes(2);
    expect(db.create).toHaveBeenCalledTimes(1);
    finish();
    await settle();
    advance(5 * MINUTE);
    expect(await failureCount()).toBe(before + 2);
  });

  it("rows that waited are written in order, with the time of their read", async () => {
    let finish!: () => void;
    db.create.mockImplementationOnce(() => new Promise((resolve) => (finish = () => resolve({}))));
    const times: number[] = [];
    for (const service of ["lead-service", "crm-service", "billing-service"] as const) {
      times.push(Date.now());
      await getSecret(KEY, service);
      advance(MINUTE);
    }
    await settle();
    expect(db.create).toHaveBeenCalledTimes(1);
    finish();
    await settle();
    expect(rows()).toStrictEqual([
      row("lead-service", KEY, null), row("crm-service", KEY, null), row("billing-service", KEY, null),
    ]);
    expect(db.create.mock.calls.map((c) => (c[0] as { data: { fetchedAt: Date } }).data.fetchedAt.getTime())).toEqual(times);
  });

  it("when 200 rows wait, further ones are dropped, counted, and tried again later", async () => {
    let finish!: () => void;
    db.create.mockImplementationOnce(() => new Promise((resolve) => (finish = () => resolve({}))));
    const before = await failureCount();
    const names = Array.from({ length: 203 }, (_, i) => `${KEY}_${i}`);
    for (const name of names) {
      process.env[name] = VALUE;
      await expect(getSecret(name, "lead-service")).resolves.toBe(VALUE);
    }
    await settle();
    expect(db.create).toHaveBeenCalledTimes(1);
    expect(await failureCount()).toBe(before + 2);
    expect(log.error).toHaveBeenCalledTimes(1);
    expect(log.error.mock.calls[0][0]).toMatchObject({ errorName: "KeyAccessQueueFull" });
    finish();
    await settle();
    expect(db.create).toHaveBeenCalledTimes(201);
    for (const name of names) {
      await getSecret(name, "lead-service");
      delete process.env[name];
    }
    await settle();
    expect(db.create).toHaveBeenCalledTimes(203);
  });

  it("a server clock that goes back doesn't stop the rows or the log lines", async () => {
    await read();
    vi.setSystemTime(Date.now() - 6 * 60 * MINUTE);
    advance(WINDOW);
    await read();
    expect(rows()).toHaveLength(2);

    db.create.mockRejectedValue(new Error("down"));
    advance(WINDOW);
    await read();
    vi.setSystemTime(Date.now() - 6 * 60 * MINUTE);
    advance(MINUTE);
    await read();
    expect(log.error).toHaveBeenCalledTimes(2);
  });

  it("a write that fails late does not remove a newer window", async () => {
    let failFirst!: (err: Error) => void;
    db.create.mockImplementationOnce(
      () => new Promise((_resolve, reject) => (failFirst = reject)),
    );
    await read();
    advance(WINDOW);
    await read();
    failFirst(new Error("late"));
    await settle();
    await read();
    expect(db.create).toHaveBeenCalledTimes(2);
  });

  it("the counter is on the registry that the bundles serve", async () => {
    expect(await registry.metrics()).toContain("callora_key_access_log_write_failures_total");
  });

  it("50 failures in a minute give one line; the next line has the number", async () => {
    db.create.mockRejectedValue(new Error("down"));
    const before = await failureCount();
    for (let i = 0; i < 50; i++) {
      await read();
      advance(1000);
    }
    expect(await failureCount()).toBe(before + 50);
    expect(log.error).toHaveBeenCalledTimes(1);
    expect(log.error.mock.calls[0][0]).toMatchObject({ failures: 1 });

    // 50s have passed since the first line. One millisecond short of a minute:
    advance(MINUTE - 50 * 1000 - 1);
    await read();
    expect(log.error).toHaveBeenCalledTimes(1);
    advance(1);
    await read();
    expect(log.error).toHaveBeenCalledTimes(2);
    // 49 unlogged from the loop, the one just short of the minute, and this one.
    expect(log.error.mock.calls[1][0]).toMatchObject({ failures: 51 });

    advance(MINUTE);
    await read();
    expect(log.error.mock.calls[2][0]).toMatchObject({ failures: 1 });
  });
});

describe("[3, 8] what a failure log line may hold", () => {
  const failures: Array<[string, unknown, string, string | undefined]> = [
    [
      "a Prisma error",
      Object.assign(new Error(MARKER), {
        name: "PrismaClientKnownRequestError",
        code: "P2021",
        meta: { target: MARKER },
        clientVersion: MARKER,
      }),
      "PrismaClientKnownRequestError",
      "P2021",
    ],
    ["a code that is text", Object.assign(new Error(MARKER), { code: MARKER }), "Error", undefined],
    [
      "a code that only starts like a Prisma code",
      Object.assign(new Error("x"), { code: `P1001 ${MARKER}` }),
      "Error",
      undefined,
    ],
    ["a thrown string", MARKER, "UnknownError", undefined],
    ["a thrown object", { message: MARKER }, "UnknownError", undefined],
  ];

  it.each(failures)("%s: name and Prisma code only", async (_label, error, errorName, errorCode) => {
    process.env[KEY] = VALUE;
    db.create.mockRejectedValue(error);
    await getSecret(KEY, "lead-service");
    await settle();
    expect(log.error.mock.calls).toStrictEqual([
      [
        { keyName: KEY, callerService: "lead-service", failures: 1, errorName, errorCode },
        "failed to write KeyAccessLog",
      ],
    ]);
    const written = everythingWritten();
    expect(written).not.toContain("MARKER62");
    expect(written).not.toContain(VALUE.slice(-12));
  });

  it("a marker in the fetch error and in the write error reaches neither row nor log", async () => {
    db.findUnique.mockRejectedValue(new Error(MARKER));
    db.create.mockRejectedValue(new Error(MARKER));
    await caught(getSecret(KEY, "lead-service"));
    await settle();
    expect(rows()).toStrictEqual([row("lead-service", KEY, "BACKEND_ERROR")]);
    expect(log.error).toHaveBeenCalledTimes(1);
    expect(everythingWritten()).not.toContain("MARKER62");
  });
});

// CAL-062 real-schema check: the real built secrets module writes KeyAccessLog
// rows through the real Prisma client into a migrated Postgres.
//
// Run by the `migrations` job in .github/workflows/ci.yml, which first builds
// shared and copies the generated client into shared/dist:
//
//   DATABASE_URL=postgresql://...@localhost:5432/... \
//     node tests/integration/key-access-log.check.mjs
//
// The name does not match tests/**/*.test.ts, so `npm run test:all` skips it.
// It never skips: without a local DATABASE_URL it exits 1.
//
// It runs itself as a child process, so that everything the code under test
// prints (pino writes straight to the file descriptor) can be searched for the
// secret, and so that a process that does not exit is killed and fails.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const CHILD_TIMEOUT_MS = 60_000;
const POLL_TIMEOUT_MS = 10_000;

function refuse(reason) {
  console.error(`key-access-log check: FAILED: ${reason}`);
  process.exit(1);
}

// Checked before anything is loaded: the Prisma client reads env files on load.
function assertLocalDatabase() {
  const raw = process.env.DATABASE_URL;
  if (!raw) refuse("DATABASE_URL is not set");
  let url;
  try {
    url = new URL(raw);
  } catch {
    refuse("DATABASE_URL is not a URL");
  }
  // A `host` query parameter overrides the host in the authority part.
  if (!LOCAL_HOSTS.has(url.hostname) || url.searchParams.has("host")) {
    refuse("DATABASE_URL must point at localhost; this check writes and deletes rows");
  }
}

/** Every 8-character window of each value, so that a part of a secret is found too. */
function fragments(values) {
  const out = [];
  for (const value of values) {
    for (let i = 0; i + 8 <= value.length; i++) out.push(value.slice(i, i + 8));
  }
  return out;
}

function assertNoSecret(text, secrets, where) {
  const found = fragments(secrets).some((f) => text.includes(f));
  // Do not print the text: it holds what must not be printed.
  assert.ok(!found, `a secret, or part of one, appears in ${where}`);
}

function parent() {
  assertLocalDatabase();

  const secrets = {
    CAL062_CHECK_PLAINTEXT: randomBytes(32).toString("hex"),
    CAL062_CHECK_ENV_PLAINTEXT: randomBytes(32).toString("hex"),
    SECRETS_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
  };
  const child = spawnSync(process.execPath, [fileURLToPath(import.meta.url)], {
    env: {
      ...process.env,
      ...secrets,
      CAL062_CHECK_CHILD: "1",
      SECRETS_BACKEND: "db",
      NODE_ENV: "production",
      LOG_LEVEL: "debug",
    },
    encoding: "utf8",
    timeout: CHILD_TIMEOUT_MS,
    killSignal: "SIGKILL",
    maxBuffer: 10 * 1024 * 1024,
  });

  const output = `${child.stdout ?? ""}${child.stderr ?? ""}`;
  try {
    assertNoSecret(output, Object.values(secrets), "the process output");
  } catch (err) {
    refuse(err.message);
  }
  process.stdout.write(output);

  if (child.error?.code === "ETIMEDOUT") {
    refuse(`the process did not exit within ${CHILD_TIMEOUT_MS / 1000}s`);
  }
  if (child.status !== 0) refuse(`exit status ${child.status ?? child.signal}`);
  console.log("key-access-log check: PASSED");
}

async function child() {
  assertLocalDatabase();

  const require = createRequire(import.meta.url);
  const secretsModule = require("../../shared/dist/secrets/index.js");
  const prisma = require("../../shared/dist/prisma/index.js").default;
  const { getSecret, getSecretSync, encryptSecret } = secretsModule;

  const plaintext = process.env.CAL062_CHECK_PLAINTEXT;
  const envPlaintext = process.env.CAL062_CHECK_ENV_PLAINTEXT;

  const run = randomBytes(6).toString("hex").toUpperCase();
  const names = {
    stored: `CAL062_CHECK_STORED_${run}`,
    fromEnv: `CAL062_CHECK_FROM_ENV_${run}`,
    unset: `CAL062_CHECK_UNSET_${run}`,
    broken: `CAL062_CHECK_BROKEN_${run}`,
    sync: `CAL062_CHECK_SYNC_${run}`,
  };
  const keyNames = Object.values(names);

  const readRows = () =>
    prisma.$queryRaw`SELECT * FROM "KeyAccessLog" WHERE "keyName" = ANY(${keyNames})`;

  const expected = [
    [names.stored, "lead-service", true, null],
    // Served from the cache: the second service must still appear.
    [names.stored, "campaign-service", true, null],
    // No PlatformSecret row, value taken from the environment: still "db".
    [names.fromEnv, "crm-service", true, null],
    [names.unset, "lead-service", false, "NOT_FOUND"],
    [names.broken, "notification-service", false, "DECRYPT_FAILED"],
    // The db backend cannot read this synchronously.
    [names.sync, "billing-service", false, "BACKEND_ERROR"],
  ];

  let ciphertext;
  try {
    const startedAt = Date.now();
    ciphertext = encryptSecret(plaintext);
    await prisma.platformSecret.create({
      data: { key: names.stored, valueEncrypted: ciphertext },
    });
    // Long enough to be a payload, but it cannot pass authentication.
    await prisma.platformSecret.create({
      data: { key: names.broken, valueEncrypted: randomBytes(48).toString("base64") },
    });
    process.env[names.fromEnv] = envPlaintext;

    assert.equal(await getSecret(names.stored, "lead-service"), plaintext);
    assert.equal(await getSecret(names.stored, "campaign-service"), plaintext);
    assert.equal(await getSecret(names.fromEnv, "crm-service"), envPlaintext);
    await assert.rejects(getSecret(names.unset, "lead-service"), {
      name: "SecretNotFoundError",
    });
    await assert.rejects(getSecret(names.broken, "notification-service"));
    assert.throws(() => getSecretSync(names.sync, "billing-service"));

    // Writes are fire-and-forget, so poll for them.
    const deadline = Date.now() + POLL_TIMEOUT_MS;
    let rows = await readRows();
    while (rows.length < expected.length && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      rows = await readRows();
    }
    assert.equal(
      rows.length,
      expected.length,
      `expected ${expected.length} KeyAccessLog rows, found ${rows.length}: a write was lost or rejected`,
    );

    for (const [keyName, service, success, errorCode] of expected) {
      const matches = rows.filter((r) => r.keyName === keyName && r.service === service);
      const label = `${service} ${keyName}`;
      assert.equal(matches.length, 1, `${label}: expected one row`);
      const [row] = matches;
      assert.equal(row.success, success, `${label}: success`);
      assert.equal(row.backend, "db", `${label}: backend`);
      assert.equal(row.errorCode, errorCode, `${label}: errorCode`);
      assert.equal(typeof row.id, "string", `${label}: id`);
      assert.ok(row.id.length > 0, `${label}: id`);
      assert.ok(row.fetchedAt instanceof Date, `${label}: fetchedAt`);
      assert.ok(
        Math.abs(row.fetchedAt.getTime() - startedAt) < CHILD_TIMEOUT_MS,
        `${label}: fetchedAt ${row.fetchedAt.toISOString()} is not the time of the fetch`,
      );
    }

    const columns = await prisma.$queryRaw`
      SELECT column_name::text AS name FROM information_schema.columns
      WHERE table_schema = current_schema() AND table_name = 'KeyAccessLog'`;
    assert.deepEqual(
      columns.map((c) => c.name).sort(),
      ["backend", "errorCode", "fetchedAt", "id", "keyName", "service", "success"],
      "KeyAccessLog columns",
    );

    // The whole table, every column.
    const everything = await prisma.$queryRaw`
      SELECT row_to_json(k)::text AS line FROM "KeyAccessLog" k`;
    assertNoSecret(
      everything.map((r) => r.line).join("\n"),
      [plaintext, envPlaintext, ciphertext, process.env.SECRETS_ENCRYPTION_KEY],
      "the KeyAccessLog table",
    );

    console.log(`key-access-log check: ${rows.length} rows verified`);
  } finally {
    try {
      await prisma.$executeRaw`DELETE FROM "KeyAccessLog" WHERE "keyName" = ANY(${keyNames})`;
      await prisma.platformSecret.deleteMany({ where: { key: { in: keyNames } } });
    } finally {
      // No process.exit: the process must end by itself, or the parent kills it.
      await prisma.$disconnect();
    }
  }
}

if (process.env.CAL062_CHECK_CHILD === "1") {
  await child();
} else {
  parent();
}

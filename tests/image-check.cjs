// CAL-311: runs inside a production image, without a network (images.yml).
//
//   node image-check.cjs <edge|core|io>
//
// The Prisma client is there once and its engine loads; everything that the bundle takes
// from a service loads; and the bundle starts and answers. A worker that can't load only
// writes a line to the log there, so each is loaded here by itself first.
//
// The bundle runs in a process of its own, which is killed once it has answered: leaving
// by itself while the engine still connects can crash (exit code 139).
const assert = require("node:assert/strict");
const { fork } = require("node:child_process");
const { existsSync, readFileSync, readdirSync } = require("node:fs");
const { createRequire } = require("node:module");
const { randomBytes } = require("node:crypto");
const { resolve } = require("node:path");

// Written out, so that a part which goes missing is noticed.
const PARTS = {
  edge: ["api-gateway/dist/middleware/tenantAuth.js", "auth-service/dist/app.js", "platform-service/dist/app.js"],
  core: [
    "analytics-service/dist/app.js", "campaign-service/dist/app.js", "campaign-service/dist/workers/index.js", "crm-service/dist/app.js",
    "crm-service/dist/workers/index.js", "lead-service/dist/app.js", "platform-service/dist/risk/anomalyWorker.js",
  ],
  io: [
    "billing-service/dist/app.js", "billing-service/dist/workers/index.js", "calling-service/dist/app.js", "calling-service/dist/workers/lostReports.js",
    "calling-service/dist/workers/numbersWorker.js", "notification-service/dist/app.js", "notification-service/dist/workers/index.js",
  ],
};

const bundle = process.argv[2];
const PORT = "4999";
process.env.PORT = PORT;
process.env.DATABASE_URL = "postgresql://check:check@127.0.0.1:1/check";
process.env.REDIS_URL = "redis://127.0.0.1:1";
for (const name of ["NEXTAUTH_SECRET", "PLATFORM_JWT_SECRET", "INTERNAL_SERVICE_TOKEN", "SECRETS_ENCRYPTION_KEY", "DNC_HASH_PEPPER", "VAPI_WEBHOOK_SECRET"]) {
  process.env[name] = randomBytes(32).toString("hex");
}

async function main() {
  assert.ok(PARTS[bundle], "name the bundle: edge, core or io");
  // Only in an image: a checkout has the source's copy and the engines of other systems.
  if (!existsSync(".git")) {
    assert.ok(!existsSync("shared/src/prisma/generated"), "a second Prisma client in shared/src");
    const engines = readdirSync("shared/dist/prisma/generated").filter((f) => f.includes("query_engine"));
    assert.equal(engines.length, 1, `engines: ${engines}`);
  }
  assert.ok(!existsSync("shared/dist/prisma/generated/generated"), "the Prisma client is copied into itself");
  const { PrismaClient } = require(resolve("shared/dist/prisma/generated/index.js"));
  // No database here: "can't reach it" (P1001) comes from the engine, so the engine works.
  await assert.rejects(new PrismaClient().$connect(), { errorCode: "P1001" });

  // Error reports: `shared` goes on without this package, so nobody would notice.
  assert.equal(typeof createRequire(resolve("shared/dist/index.js"))("@sentry/node").captureException, "function");

  const start = resolve(`bundles/${bundle}/dist/index.js`);
  const used = [...new Set([...readFileSync(start, "utf8").matchAll(/["']@callora\/([a-z-]+\/dist\/[\w/.]+)["']/g)].map((m) => m[1]))].sort();
  assert.deepEqual(used, PARTS[bundle], "the bundle uses other parts than listed here");
  const load = createRequire(start);
  for (const part of used) {
    load(`@callora/${part}`);
    console.log(`loads: ${part}`);
  }

  load(start);
  for (let i = 0; ; i++) {
    const status = await fetch(`http://127.0.0.1:${PORT}/health`).then((r) => r.status, () => null);
    if (status) {
      assert.equal(status, 200, "/health");
      console.log("starts, and /health answers 200");
      return;
    }
    assert.ok(i < 60, "the bundle doesn't answer");
    await new Promise((ok) => setTimeout(ok, 250));
  }
}

if (process.send) {
  main().then(
    () => process.send("passed"),
    (err) => {
      console.error(err);
      process.exit(1);
    },
  );
} else {
  let passed = false;
  const child = fork(__filename, process.argv.slice(2));
  child.on("message", (message) => {
    passed = message === "passed";
    child.kill("SIGKILL");
  });
  // Also if it dies by itself before it has answered.
  child.on("exit", (code, signal) => {
    if (!passed) console.error(`failed: exit code ${code}, signal ${signal}`);
    process.exit(passed ? 0 : 1);
  });
}

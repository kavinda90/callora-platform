// CAL-311: runs inside a production image, without a network (the `images` job in ci.yml).
// The Prisma client and its engine load, no copy of it is nested in another, and each
// service that the bundle holds can be loaded.
const assert = require("node:assert/strict");
const { existsSync, readdirSync } = require("node:fs");
const { randomBytes } = require("node:crypto");

process.env.DATABASE_URL = "postgresql://check:check@127.0.0.1:1/check";
process.env.REDIS_URL = "redis://127.0.0.1:1";
for (const name of ["NEXTAUTH_SECRET", "PLATFORM_JWT_SECRET", "INTERNAL_SERVICE_TOKEN", "SECRETS_ENCRYPTION_KEY", "DNC_HASH_PEPPER", "VAPI_WEBHOOK_SECRET"]) {
  process.env[name] = randomBytes(32).toString("hex");
}

async function main() {
  assert.ok(!existsSync("shared/dist/prisma/generated/generated"), "the Prisma client is copied into itself");
  const { PrismaClient } = require("./shared/dist/prisma/generated/index.js");
  // No database here: "can't reach it" (P1001) comes from the engine, so the engine works.
  await assert.rejects(new PrismaClient().$connect(), { errorCode: "P1001" });
  const services = readdirSync("services");
  assert.ok(services.length > 1, "no services in the image");
  for (const name of services) {
    // The gateway has no app.js: its index.js starts it, which is fine here.
    require(`./services/${name}/dist/${name === "api-gateway" ? "index" : "app"}.js`);
    console.log(`loads: ${name}`);
  }
}

main().then(
  () => process.exit(0), // the queues keep trying to reach Redis
  (err) => {
    console.error(err);
    process.exit(1);
  },
);

/** CAL-069: the production compose files give each bundle the settings it can't work without. */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const BUNDLES = ["edge", "core", "io"];

function settings(file: string, bundle: string): Record<string, string> {
  const text = readFileSync(resolve(__dirname, "..", file), "utf8");
  const service = text.split(new RegExp(`\\n  ${bundle}:\\n`))[1].split(/\n(?:  )?[a-z]\w*:\n/)[0];
  return Object.fromEntries([...service.matchAll(/^ {6}([A-Z][A-Z0-9_]*): (.*)$/gm)].map(([, k, v]) => [k, v]));
}

describe.each(["docker-compose.compact.yml", "docker-compose.tiny.yml"])("%s", (file) => {
  it.each(BUNDLES)("%s has the required secrets, and the deploy stops without them", (bundle) => {
    const env = settings(file, bundle);
    for (const name of ["SECRETS_ENCRYPTION_KEY", "DNC_HASH_PEPPER", "INTERNAL_SERVICE_TOKEN"]) {
      expect(env[name], name).toMatch(new RegExp(`^\\$\\{${name}:\\?`));
    }
    expect(env.SECRETS_BACKEND).toBe("db");
  });

  it("every program gets the address for error reports (CAL-123)", () => {
    const programs = file.includes("compact") ? [...BUNDLES, "frontend"] : BUNDLES;
    for (const name of programs) {
      expect(settings(file, name).SENTRY_DSN, name).toBe("${SENTRY_DSN:-}");
      expect(settings(file, name).SENTRY_TRACES_SAMPLE_RATE, name).toBe("${SENTRY_TRACES_SAMPLE_RATE:-0}");
    }
  });

  it("core and io know where lead-service is", () => {
    expect(settings(file, "core").LEAD_SERVICE_URL).toMatch(/^http:\/\/localhost:4002/);
    expect(settings(file, "io").LEAD_SERVICE_URL).toBe("http://core:4002");
  });

  // calling-service, which io loads, doesn't start without it.
  it("the deploy stops without the secret that Vapi's reports are checked with", () => {
    expect(settings(file, "io").VAPI_WEBHOOK_SECRET).toMatch(/^\$\{VAPI_WEBHOOK_SECRET:\?/);
  });

  // Without the address, unsubscribe links point to localhost (CAL-059).
  it("io knows the app's address and the reply domain", () => {
    expect(settings(file, "io").APP_URL).toBe("${TENANT_APP_ORIGIN}");
    expect(settings(file, "io").COLD_EMAIL_REPLY_DOMAIN).toBe("${COLD_EMAIL_REPLY_DOMAIN:-}");
  });

  it("only edge has the platform secret", () => {
    expect(BUNDLES.filter((b) => "PLATFORM_JWT_SECRET" in settings(file, b))).toEqual(["edge"]);
  });

  // Signup and checkout would then buy phone numbers: after CAL-037 part 8 and the price check (D-016).
  it("edge and io don't know where calling-service is yet", () => {
    for (const bundle of ["edge", "io"]) expect(settings(file, bundle)).not.toHaveProperty("CALLING_SERVICE_URL");
  });
});

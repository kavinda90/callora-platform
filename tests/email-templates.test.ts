/** CAL-143 — a service that asks for an email template that doesn't exist sends nothing. */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";

const ROOT = join(__dirname, "..");
const read = (file: string) => readFileSync(join(ROOT, file), "utf8");

// `org_suspended_anomaly`: CAL-138, waits for a decision.
const MISSING = ["org_suspended_anomaly"];

it("every template a service asks for exists", () => {
  const source = read("services/notification-service/src/routes/send.ts");
  const table = source.slice(source.indexOf("const templates"), source.indexOf("\n};"));
  const known = [...table.matchAll(/^ {2}(\w+): \(/gm)].map((m) => m[1]);
  const files = execFileSync("git", ["ls-files", "services/*/src/*.ts"], { cwd: ROOT, encoding: "utf8" })
    .split("\n")
    .filter((f) => f && !f.includes("__tests__") && !f.startsWith("services/notification-service/"));
  const asked = files.flatMap((f) => {
    const text = read(f);
    // auth-service asks through `lib/notify.ts`.
    if (!text.includes("/internal/send-email") && !text.includes("sendNotificationEmail")) return [];
    return [...text.matchAll(/(?:\btemplate: |\bsend(?:NotificationEmail|Notification)\(\s*)"(\w+)"/g)].map((m) => m[1]);
  });

  expect(new Set(asked)).toEqual(
    new Set(["callBack", "dunning", "paymentFailed", "passwordReset", "qualifiedLead", "teamInvitation", "trialExpiry", "verifyEmail", "weeklyCoaching", "welcome", ...MISSING]),
  );
  expect([...new Set(asked)].filter((t) => !known.includes(t))).toEqual(MISSING);
});

it.each(["docker-compose.compact.yml", "docker-compose.tiny.yml"])("%s: every bundle that sends email knows where to", (file) => {
  const text = read(file);
  expect(text.slice(text.indexOf("\n  io:"))).toContain("      PORT: 4004\n");
  for (const bundle of ["core", "io"]) {
    const block = text.slice(text.indexOf(`\n  ${bundle}:`) + 1).split(/\n {2}\w+:\n/)[0];
    // notification-service runs in `io`.
    const host = bundle === "io" ? "localhost" : "io";
    expect(block, bundle).toContain(`NOTIFICATION_SERVICE_URL: http://${host}:4004\n`);
  }
});

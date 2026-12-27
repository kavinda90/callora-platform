/**
 * CAL-169 (plan section 9) — nothing sends a tenant's email past the claim. A
 * new sender has to be listed here, with its claim.
 */
import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

const SRC = join(__dirname, "..");
const files = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    if (e.name === "__tests__") return [];
    const path = join(dir, e.name);
    return e.isDirectory() ? files(path) : path.endsWith(".ts") ? [path] : [];
  });
/** Without comments, so that only code counts. */
const code = new Map(
  files(SRC).map((path) => [
    relative(SRC, path),
    readFileSync(path, "utf8").replace(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, ""),
  ]),
);
const using = (pattern: RegExp) =>
  [...code].filter(([, text]) => pattern.test(text)).map(([file]) => file).sort();

const CLAIMING_SENDERS = ["workers/coldSendAdhoc.ts", "workers/coldSendWorker.ts"];
const BATCH_SENDER = "workers/emailCampaignWorker.ts";

describe("who may send", () => {
  it("sendResendEmail: the two claiming senders", () => {
    expect(using(/\bsendResendEmail\b/)).toEqual(["lib/resendClient.ts", ...CLAIMING_SENDERS]);
  });

  it("sendResendBatch: the campaign worker", () => {
    expect(using(/\bsendResendBatch\b/)).toEqual(["lib/resendClient.ts", BATCH_SENDER]);
  });

  it.each([
    ...CLAIMING_SENDERS.map((file) => [file, "sendResendEmail"]),
    [BATCH_SENDER, "sendParts"],
  ])("%s claims before it sends and saves the result after", (file, sender) => {
    const text = code.get(file)!;
    expect(text.match(new RegExp(`\\b${sender}\\(`, "g"))).toHaveLength(1);
    const send = text.indexOf(`await ${sender}(`);
    expect(text.indexOf("await claimEmails(")).toBeGreaterThan(-1);
    expect(text.indexOf("await claimEmails(")).toBeLessThan(send);
    expect(text.lastIndexOf("await settleEmail(")).toBeGreaterThan(send);
  });

  it("the campaign worker asks Resend only in `sendParts`", () => {
    const text = code.get(BATCH_SENDER)!;
    expect(text.match(/\bsendResendBatch\(/g)).toHaveLength(1);
    expect(text).toMatch(/\bfunction sendParts\b(?:(?!\n}\n)[^])*\bsendResendBatch\(/);
  });

  it("only the Resend client names Resend's host, and its raw request stays private", () => {
    expect(using(/api\.resend\.com/)).toEqual(["lib/resendClient.ts"]);
    expect(using(/export\s+(async\s+)?function\s+resendFetch|export\s*\{[^}]*\bresendFetch\b/)).toEqual([]);
  });

  it("the mail server is used only by lib/email.ts", () => {
    expect(using(/["']nodemailer["']/)).toEqual(["lib/mailServer.ts"]);
    expect(using(/\.sendMail\(|["']\.{1,2}\/(?:lib\/)?mailServer\.js["']/)).toEqual(["lib/email.ts"]);
  });

  it("Resend's own package isn't used", () => {
    expect(using(/from\s+["']resend["']|require\(["']resend["']\)|import\(["']resend["']\)|\bbatch\.send\b/)).toEqual([]);
  });
});

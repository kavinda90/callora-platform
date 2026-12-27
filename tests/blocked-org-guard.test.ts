/**
 * CAL-124: every file that contacts a vendor or a prospect says here how it is
 * stopped for a blocked organisation (overdue, suspended, cancelled), or why it
 * goes on. A new file fails this test until someone decides.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = resolve(__dirname, "..");

/** Requests to our own services are left out, except for sending an email. */
const CONTACT =
  /\baxios\.\w+\(|\bfetch\((?!\s*`\$\{\w+(\.\w+\([^`]*?\))?\}\/(internal|health)\b)|new (GoogleGenerativeAI|Resend)\(|\bcreateTransport\(|\b(sendResendEmail|sendResendBatch|purchaseNumber|postPublic|readPublicPage)\(|\/internal\/send-email`/;

type Check = "isOrgBlocked" | "meterAndCharge" | "assertWithinQuota" | "claimEmails";
type Entry = { check: Check } | { goesOn: string };
const by = (check: Check): Entry => ({ check });
const goesOn = (reason: string): Entry => ({ goesOn: reason });

const OWN_EMAIL = goesOn("our own email to the customer or to us");
const SIGNED_IN = goesOn("only from signed-in routes, which answer 402");
const AFTER_CALL = goesOn("only for a call that took place");
const CLIENT = goesOn("the client; calls and email are metered before it is used");
const NO_CUSTOMER = goesOn("not for a customer");

const FILES: Record<string, Entry> = {
  "api-gateway/src/middleware/rateLimitOrg.ts": NO_CUSTOMER,
  "api-gateway/src/observability.ts": NO_CUSTOMER,
  "auth-service/src/routes/auth.ts": OWN_EMAIL,
  "billing-service/src/routes/billing.ts": OWN_EMAIL,
  "billing-service/src/workers/dunningWorker.ts": OWN_EMAIL,
  "calling-service/src/services/calendarSync.ts": AFTER_CALL,
  "calling-service/src/services/callSignals.ts": goesOn("ends a live call, or transfers it to a person"),
  "calling-service/src/services/numberProvisioner.ts": by("isOrgBlocked"),
  "calling-service/src/services/numberReputation.ts": by("isOrgBlocked"),
  "calling-service/src/services/promptShadow.ts": by("isOrgBlocked"),
  "calling-service/src/services/transcriptRag.ts": AFTER_CALL,
  "calling-service/src/services/vapiClient.ts": CLIENT,
  "calling-service/src/services/vapiProvisioning.ts": goesOn("nothing uses it"),
  "campaign-service/src/services/callScorecard.ts": goesOn("scorecardWorker checks first; otherwise signed-in routes"),
  "campaign-service/src/services/coachingAnalyzer.ts": goesOn("coachingDigestWorker checks first; otherwise signed-in routes"),
  "campaign-service/src/workers/callCompletedWorker.ts": OWN_EMAIL,
  "campaign-service/src/workers/coachingDigestWorker.ts": by("isOrgBlocked"),
  "campaign-service/src/workers/trialExpiryWorker.ts": OWN_EMAIL,
  "crm-service/src/services/ghlClient.ts": goesOn("signed-in routes, or the result of a call that took place"),
  "crm-service/src/workers/webhookDeliveryWorker.ts": by("isOrgBlocked"),
  "lead-service/src/lib/publicPage.ts": goesOn("the reader; only enrichment.ts uses it"),
  "lead-service/src/services/enrichment.ts": SIGNED_IN,
  "lead-service/src/services/gemini.ts": goesOn("signed-in routes, a call that took place, or leads just found"),
  "lead-service/src/services/leadScorer.ts": goesOn("signed-in routes, or leads just found"),
  "lead-service/src/services/places.ts": goesOn("/internal/scrape checks first with assertWithinQuota"),
  "notification-service/src/lib/coldEmailAi.ts": goesOn("openers: the senders check first; replies: how an opt-out is recognised"),
  // claimEmails charges with chargeInTx, which refuses (CAL-169).
  "notification-service/src/lib/email.ts": by("claimEmails"),
  "notification-service/src/lib/postmaster.ts": NO_CUSTOMER,
  "notification-service/src/lib/resendClient.ts": CLIENT,
  "notification-service/src/lib/snds.ts": NO_CUSTOMER,
  // claimEmails charges with chargeInTx, which refuses (CAL-169).
  "notification-service/src/workers/coldSendAdhoc.ts": by("claimEmails"),
  "notification-service/src/workers/coldSendWorker.ts": by("isOrgBlocked"),
  "notification-service/src/workers/emailCampaignWorker.ts": by("isOrgBlocked"),
  "platform-service/src/risk/anomalyWorker.ts": OWN_EMAIL,
  "platform-service/src/risk/signupRisk.ts": NO_CUSTOMER,
  "platform-service/src/routes/emails.ts": OWN_EMAIL,
};

const sources = execFileSync(
  "git",
  ["ls-files", "--cached", "--others", "--exclude-standard", "services/*/src/*.ts"],
  { cwd: ROOT, encoding: "utf8" }
)
  .split("\n")
  .filter((f) => f && !f.includes("__tests__"));
const read = (file: string) => readFileSync(resolve(ROOT, file), "utf8");
const withoutComments = (code: string) => code.replace(/\/\*[\s\S]*?\*\/|(^|\s)\/\/.*$/gm, "$1");
const contacts = (code: string) => CONTACT.test(withoutComments(code));

describe("files that contact a vendor or a prospect", () => {
  it("are all listed, with nothing listed that doesn't", () => {
    const found = sources.filter((f) => contacts(read(f))).map((f) => f.replace("services/", ""));
    expect(found.sort()).toEqual(Object.keys(FILES).sort());
  });

  it.each(Object.entries(FILES).flatMap(([f, e]) => ("check" in e ? [[f, e.check]] : [])))(
    "%s calls %s",
    (file, check) => {
      expect(withoutComments(read(`services/${file}`))).toMatch(new RegExp(`\\b${check}\\(`));
    }
  );

  it("the search route checks before it searches", () => {
    const code = withoutComments(read("services/lead-service/src/routes/internal.ts"));
    expect(code).toMatch(/\bassertWithinQuota\(/);
  });

  it.each([
    'await fetch("https://api.vendor.test/send")',
    "await fetch(webhook.url, { method: 'POST' })",
    "fetch(`${VENDOR_BASE}/v1/calls`)",
    "axios.post(url, body)",
    "await postPublic(webhook.url, { headers, body })",
    "await readPublicPage(url)",
    "new GoogleGenerativeAI(key)",
    "fetch(`${NOTIFICATION_URL}/internal/send-email`, {})",
  ])("the scan sees: %s", (code) => expect(contacts(code)).toBe(true));

  it.each(["fetch(`${CALLING_SERVICE_URL}/internal/call`, {})", "fetch(\n  `${LEAD_SERVICE_URL}/internal/scrape`)", '// fetch("https://api.vendor.test")'])(
    "the scan leaves out: %s",
    (code) => expect(contacts(code)).toBe(false)
  );
});

describe("evenIfBlocked", () => {
  it("is used by the route for our own email only", () => {
    const users = sources.filter((f) => /\bevenIfBlocked\b/.test(withoutComments(read(f))));
    expect(users).toEqual(["services/notification-service/src/routes/send.ts"]);
  });
});

describe("/internal/send-email", () => {
  it("is called only for our own email to customers, never by calling-service (CAL-131)", () => {
    const callers = sources.filter((f) => /\/internal\/send-email\b/.test(withoutComments(read(f))));
    expect(callers.map((f) => f.replace("services/", "")).sort()).toEqual([
      "auth-service/src/routes/auth.ts",
      "billing-service/src/routes/billing.ts",
      "billing-service/src/workers/dunningWorker.ts",
      "campaign-service/src/workers/callCompletedWorker.ts",
      "campaign-service/src/workers/coachingDigestWorker.ts",
      "campaign-service/src/workers/trialExpiryWorker.ts",
      "platform-service/src/risk/anomalyWorker.ts",
      "platform-service/src/routes/emails.ts",
    ]);
  });
});

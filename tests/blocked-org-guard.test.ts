/**
 * CAL-124: every file that contacts a vendor or a prospect says here how it is
 * stopped for a blocked organisation (overdue, suspended, cancelled), or why it
 * goes on. A new file fails this test until someone decides.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const ROOT = resolve(__dirname, "..");

/**
 * Requests to our own services are left out, except for sending an email. A request
 * function under another name isn't seen (`const send = https.request`): two files do that,
 * crm's publicPost.ts and lead's publicPage.ts, and their callers are listed.
 */
const CONTACT =
  /\baxios(?:\.\w+)?\(|\bhttps?\.(?:request|get)\(|(?<!function )\b(?:sendEmail|createCall)\(|\bfetch\((?!\s*`\$\{\w+(\.\w+\([^`]*?\))?\}\/(internal|health)\b)|new (GoogleGenerativeAI|Resend)\(|\bcreateTransport\(|\.sendMail\(|(?<!function )\b(sendResendEmail|sendResendBatch|buyNumber|importNumber|postPublic|readPublicPage)\(|\/internal\/send-email`/g;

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
  // Password and verification emails; an invitation is refused for a blocked customer first (CAL-259).
  "auth-service/src/lib/notify.ts": OWN_EMAIL,
  "billing-service/src/routes/billing.ts": OWN_EMAIL,
  "billing-service/src/workers/dunningWorker.ts": OWN_EMAIL,
  "calling-service/src/services/calendarSync.ts": AFTER_CALL,
  "calling-service/src/services/callSignals.ts": goesOn("ends a live call, or transfers it to a person"),
  "calling-service/src/services/numberProvisioner.ts": by("isOrgBlocked"),
  "calling-service/src/services/numberReputation.ts": by("isOrgBlocked"),
  "calling-service/src/services/promptShadow.ts": by("isOrgBlocked"),
  "calling-service/src/services/transcriptRag.ts": AFTER_CALL,
  "calling-service/src/services/twilioClient.ts": CLIENT,
  "calling-service/src/services/vapi.ts": by("isOrgBlocked"),
  "calling-service/src/services/vapiClient.ts": CLIENT,
  "campaign-service/src/services/callScorecard.ts": goesOn("scorecardWorker checks first; otherwise signed-in routes"),
  "campaign-service/src/services/coachingAnalyzer.ts": goesOn("coachingDigestWorker checks first; otherwise signed-in routes"),
  "campaign-service/src/workers/callCompletedWorker.ts": OWN_EMAIL,
  "campaign-service/src/workers/coachingDigestWorker.ts": by("isOrgBlocked"),
  "campaign-service/src/workers/trialExpiryWorker.ts": OWN_EMAIL,
  "crm-service/src/services/ghlClient.ts": goesOn("signed-in routes, or the result of a call that took place"),
  "crm-service/src/workers/webhookDeliveryWorker.ts": by("isOrgBlocked"),
  "lead-service/src/services/enrichment.ts": SIGNED_IN,
  "lead-service/src/services/gemini.ts": goesOn("signed-in routes, a call that took place, or leads just found"),
  "lead-service/src/services/leadScorer.ts": goesOn("signed-in routes, or leads just found"),
  "lead-service/src/services/places.ts": goesOn("/internal/scrape checks first with assertWithinQuota"),
  "notification-service/src/lib/coldEmailAi.ts": goesOn("openers: the senders check first; replies: how an opt-out is recognised"),
  // claimEmails charges with chargeInTx, which refuses (CAL-169).
  "notification-service/src/lib/email.ts": by("claimEmails"),
  "notification-service/src/lib/mailServer.ts": CLIENT,
  "notification-service/src/lib/postmaster.ts": NO_CUSTOMER,
  "notification-service/src/lib/resendClient.ts": CLIENT,
  "notification-service/src/lib/snds.ts": NO_CUSTOMER,
  "notification-service/src/routes/emailMarketing.ts": by("isOrgBlocked"),
  "notification-service/src/routes/send.ts": OWN_EMAIL,
  // claimEmails charges with chargeInTx, which refuses (CAL-169).
  "notification-service/src/workers/coldSendAdhoc.ts": by("claimEmails"),
  "notification-service/src/workers/coldSendWorker.ts": by("isOrgBlocked"),
  "notification-service/src/workers/emailCampaignWorker.ts": by("isOrgBlocked"),
  "platform-service/src/risk/anomalyWorker.ts": OWN_EMAIL,
  "platform-service/src/risk/signupRisk.ts": NO_CUSTOMER,
  "platform-service/src/routes/emails.ts": OWN_EMAIL,
};

/** How many places contact someone, where it is more than one. */
const PLACES: Record<string, number> = {
  "calling-service/src/services/calendarSync.ts": 9,
  "calling-service/src/services/numberProvisioner.ts": 2,
  "calling-service/src/services/numberReputation.ts": 2,
  "calling-service/src/services/vapiClient.ts": 5,
  "crm-service/src/services/ghlClient.ts": 3,
  "notification-service/src/lib/email.ts": 2,
  "notification-service/src/lib/postmaster.ts": 2,
};

const sources = execFileSync(
  "git",
  ["ls-files", "--cached", "--others", "--exclude-standard", "services/*/src/*.ts"],
  { cwd: ROOT, encoding: "utf8" }
)
  .split("\n")
  .filter((f) => f && !f.includes("__tests__"));
const read = (file: string) => readFileSync(resolve(ROOT, file), "utf8");
/** The compiler removes them: `"*\/*"` or `//` inside a text isn't a comment. */
const withoutComments = (code: string) =>
  ts.transpileModule(code, {
    compilerOptions: { removeComments: true, target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext, verbatimModuleSyntax: true },
  }).outputText;
const contacts = (code: string) => withoutComments(code).match(CONTACT)?.length ?? 0;

describe("files that contact a vendor or a prospect", () => {
  it("are all listed, with nothing listed that doesn't", () => {
    const found = Object.fromEntries(
      sources.map((f) => [f.replace("services/", ""), contacts(read(f))] as const).filter(([, places]) => places > 0),
    );
    // One more place in a listed file needs the same decision as a new file.
    expect(found).toEqual(Object.fromEntries(Object.keys(FILES).map((f) => [f, PLACES[f] ?? 1])));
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
    "await axios({ url, method: 'POST' })",
    'https.request(options, done)',
    "await sendEmail({ to })",
    "await createCall(input)",
    'const any = "*/*"; await fetch(url); /* end */',
    'const link = "x //"; await fetch(url);',
    "fetch(`${NOTIFICATION_URL}/internal/send-email`, {})",
  ])("the scan sees: %s", (code) => expect(contacts(code)).toBe(1));

  it.each(["fetch(`${CALLING_SERVICE_URL}/internal/call`, {})", "fetch(\n  `${LEAD_SERVICE_URL}/internal/scrape`)", '// fetch("https://api.vendor.test")'])(
    "the scan leaves out: %s",
    (code) => expect(contacts(code)).toBe(0)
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
    const callers = sources.map((f) => [f.replace("services/", ""), withoutComments(read(f)).match(/\/internal\/send-email\b/g)?.length ?? 0] as const);
    expect(Object.fromEntries(callers.filter(([, places]) => places))).toEqual({
      "auth-service/src/lib/notify.ts": 1,
      "billing-service/src/routes/billing.ts": 1,
      "billing-service/src/workers/dunningWorker.ts": 1,
      "campaign-service/src/workers/callCompletedWorker.ts": 1,
      "campaign-service/src/workers/coachingDigestWorker.ts": 1,
      "campaign-service/src/workers/trialExpiryWorker.ts": 1,
      "platform-service/src/risk/anomalyWorker.ts": 1,
      "platform-service/src/routes/emails.ts": 1,
    });
    // auth-service's helper: an invitation checks for a blocked customer itself.
    expect(sources.filter((f) => /import[^;]*\bsendNotificationEmail\b/.test(read(f)))).toEqual([
      "services/auth-service/src/routes/auth.ts",
      "services/auth-service/src/routes/invitations.ts",
    ]);
  });
});

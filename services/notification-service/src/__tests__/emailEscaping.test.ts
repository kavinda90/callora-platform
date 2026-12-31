/** CAL-166: no value given to our own emails can add a link or other HTML to them. */
import { expect, it } from "vitest";
import { callBackEmail } from "../emails/callBack.js";
import { dunningEmail } from "../emails/dunning.js";
import { passwordResetEmail } from "../emails/passwordReset.js";
import { paymentFailedEmail } from "../emails/paymentFailed.js";
import { qualifiedLeadEmail } from "../emails/qualifiedLead.js";
import { trialExpiryEmail } from "../emails/trialExpiry.js";
import { verifyEmail } from "../emails/verifyEmail.js";
import { weeklyCoachingEmail } from "../emails/weeklyCoaching.js";
import { welcomeEmail } from "../emails/welcome.js";

const X = `https://app.test/"><b id='x'>`;
const n = X as never;

it.each([
  ["welcome", () => welcomeEmail(X, X, null)],
  ["qualifiedLead", () => qualifiedLeadEmail(X, { businessName: X, phone: X, interestScore: 8 }, X, X)],
  ["callBack", () => callBackEmail({ adminName: X, businessName: X, phone: X, reason: X, tasksUrl: X })],
  ["trialExpiry", () => trialExpiryEmail(X, 3, X)],
  ["passwordReset", () => passwordResetEmail(X, X)],
  ["verifyEmail", () => verifyEmail({ verifyUrl: X })],
  ["paymentFailed", () => paymentFailedEmail(X, X)],
  ["dunning", () => dunningEmail("DUNNING_DAY_0_FAILED", { name: X, billingUrl: X, amountFormatted: X })],
  ["weeklyCoaching", () =>
    weeklyCoachingEmail({
      recipientName: X, weekStart: X, headline: X, summary: X,
      stats: { callsTotal: n, callsConnected: n, callsQualified: n, callsBooked: n, avgDurationSec: n },
      benchmarks: { orgRate: n, topQuartileRate: n },
      insights: [{ kind: "STRENGTH", title: X, body: X }],
    })],
])("%s", (_name, render) => {
  const { html } = render();
  expect(html).not.toContain("<b id");
  expect(html).not.toContain('app.test/"');
});

it.each(["https://evil.test/x?y=1", "www.evil.test", "evil.test/login", "HTTP://EVIL.TEST"])("a web address that a caller spelled out isn't in the email: %s", (address) => {
  const { html } = callBackEmail({ adminName: "Kim", businessName: "Biz", phone: "+14155550100", reason: `Go to ${address} now. Price for 2.5 hours.\nMornings`, tasksUrl: "https://app.test/tasks" });
  expect(html).toContain("Go to [web address removed] now. Price for 2.5 hours.<br>Mornings");
  expect(html.toLowerCase()).not.toContain("evil");
});

it("a link with a query is escaped once", () => {
  for (const { html } of [paymentFailedEmail("Kim", "https://app.test/b?x=1&y=2"), passwordResetEmail("Kim", "https://app.test/b?x=1&y=2")]) {
    expect(html).toContain('href="https://app.test/b?x=1&amp;y=2"');
  }
});

it("the trial reminder names the price of the Starter plan (D-030)", () => {
  const { html } = trialExpiryEmail("Kim", 7, "https://app.test/billing");
  expect(html.match(/\$\d+/g)).toEqual(["$99"]);
});

it("the team's weekly report says that it is the team's (D-038)", () => {
  const input = {
    recipientName: "Kim", weekStart: "2026-12-21", headline: null, summary: null, insights: [],
    stats: { callsTotal: 4, callsConnected: 3, callsQualified: 1, callsBooked: 0, avgDurationSec: 60 },
    benchmarks: { orgRate: 0.25, topQuartileRate: null },
  };
  const team = weeklyCoachingEmail({ ...input, team: true });
  expect(team.subject).toBe("Team coaching report — week of 2026-12-21");
  expect(team.html).toContain("because you are an admin");
  expect(team.html).not.toContain("Org average");
  expect(weeklyCoachingEmail(input).subject).toBe("Coaching digest — week of 2026-12-21");
});

# Decision log

Newest first. One entry per decision: what, why, who. Agents check this before re-proposing anything.

## D-038 — 2026-12-30 — Pro's spending limit, the team's weekly report
1. The standard safety limit for Pro is $150 a day and $1,500 a month, because the calls of the plan alone take $1,000. The other plans keep $100 and $1,000. An operator can still set another limit for one customer (CAL-315).
2. Every Monday the coaching report of the whole team is made and emailed to the customer's first admin (CAL-085).
3. A one-person company gets only the team's report, not a personal one too. Only admins can open the team's report in the app (CAL-318). — Kavinda

## D-037 — 2026-12-29 — Call-back email, late verdicts, a third test call
1. When the AI has promised someone a call back, the customer's admins get an email with the business name, the phone number and what the person wants, once per call (CAL-301).
2. Calls that weren't judged because the customer's AI usage or spending limit was used up are judged once there is room again. The usual "qualified lead" email is then sent late (CAL-287).
3. One more short test call to Kavinda's own phone, started by Kavinda. — Kavinda

## D-036 — 2026-12-30 — Undoing the AI's marks, scripts, call backs
1. A customer's admins may undo a do-not-call mark that only the AI made, never one that follows a person's own clear words. The page shows what was said, and each undo is logged (CAL-299).
2. There is no default script. Customers get a neutral example, which they must edit and save before anyone can be called (CAL-297).
3. The AI doesn't transfer calls at launch. It says that someone will call back, and the customer's team gets a task (CAL-286). — Kavinda

## D-035 — 2026-12-29 — How the AI introduces itself
The AI doesn't say by itself that it is an AI, as in Retell AI's defaults. When someone asks, it says so clearly and never claims to be human. Every call opens with the name that the customer gave their AI caller and the name of their company: "Hi, this is Maya from Acme. Is this Biz?" (CAL-294). Asking "Are you a robot?" or saying "this is a robot" no longer ends the call or blocks the number; a request to stop still does (CAL-296). The lawyer still has to confirm this for the US, Canada and Singapore. — Kavinda

## D-034 — 2026-12-29 — No recordings, limits on call minutes, a second test call
1. Vapi keeps no audio recording of any call (CAL-283). The written transcript stays; the lawyer is asked about it.
2. Paid plans include 600 call minutes a month (Starter) and 2,000 (Pro). A call on a paid plan ends after 5 minutes at most (CAL-284).
3. One more short test call to Kavinda's own phone, started by Kavinda. — Kavinda

## D-033 — 2026-12-29 — Deleted customers' data, limits per plan, contacts, downloads
1. When a customer is deleted, these are erased at once: campaigns, deals, notes, emails, call analysis, their calls at Vapi and their saved card at Stripe. Kept without limit: opt-outs, and each call's time, length and outcome. Kept for a set time: proof of consent with the phone number 5 years; invoices, payments and the audit log 7 years; the email log 12 months (CAL-121). The lawyer still has to confirm the periods.
2. Overdue, suspended and cancelled customers may download and delete their data (CAL-121).
3. Monthly limits: Starter 150 lead searches, 10 million AI tokens, 5,000 emails; Pro 750 lead searches, 50 million AI tokens, 25,000 emails (CAL-261).
4. Every qualified lead is added to the customer's contacts automatically (CAL-281).
5. The web server ends a response after 6 minutes instead of 2, for the whole site (CAL-122). — Kavinda

## D-032 — 2026-12-28 — Team rules, homepage, no extra charges at launch
1. Team invitations (CAL-259): 1, 3 and 10 people for trial, Starter and Pro; admins and open invitations count. A removed person's open work goes to the admin who removes them; notes and history keep the name. After moving to a smaller plan everyone keeps access, but nobody can be invited until enough are removed. The invitation email shows only the inviter's address.
2. Only admins may take someone off the do-not-call, blacklist and suppression lists or switch sandbox mode (CAL-269). The roles offered are Admin and Member.
3. The homepage loses the "Before vs After" table and the hidden, invented customer quotes.
4. Callora launches without charges for extra use: calls and leads stop at the plan's limit (CAL-273). — Kavinda

## D-031 — 2026-12-28 — One contact address; extra usage only with consent
1. The contact address everywhere is hello@callora.ai (CAL-263).
2. Customers may pay for calls and leads on top of their plan, but only after they have agreed to it. How they agree and what it costs is still open. Until it is built, calls and leads stop at the plan's limit, and the website says so (CAL-273). — Kavinda

## D-030 — 2026-12-28 — How a trial stays under $10, and what the website may say
1. A call during a free trial ends after 2 minutes. A trial keeps its 25 calls (CAL-076).
2. A trial pauses after 14 days also if the customer bought credit. They keep the credit, and it is refunded on request.
3. The trial reminder email names $99 instead of $49, and its customer quote is removed.
4. The website loses its unproven claims, the invented call count, the made-up live call and "All systems operational" (CAL-262, CAL-263).
5. A corrected privacy policy is drafted for the lawyer. It isn't published before the lawyer has agreed (CAL-263). — Kavinda

## D-029 — 2026-12-28 — Trials, invitations, website promises
1. A free trial pauses after 14 days unless the customer picks a plan, and may cost Callora at most $10 in total (CAL-076, CAL-261).
2. Team invitations are built next, with the email to the invited person (CAL-259). Until then there is one user per plan.
3. Both website pages show the same plans, without Slack, SSO, knowledge base, number pool, several users, cold email and SOC2. Pro is described as more calls and leads; its other features stay open to everyone (CAL-260). — Kavinda

## D-028 — 2026-12-28 — Plans at launch
Per month: free trial $0, 25 calls, 50 leads. Starter $99, 500 calls, 1,000 leads. Pro $299, 2,000 calls, 5,000 leads. Enterprise stays "Contact us", without a plan in the database (CAL-252, CAL-260). — Kavinda

## D-027 — 2026-12-28 — Everyone pays in US dollars
Stripe's automatic currency conversion is off on the payment page. With it, a Canadian card was charged CA$298.34 for an upgrade that Callora showed as $200.00, with a 4% fee inside. Customers' banks may still add their own fee (CAL-258). — Kavinda

## D-026 — 2026-12-28 — API keys of former admins, no GoHighLevel at launch
1. When someone loses the admin role, their API keys stop working at once and the customer's Zapier token is replaced. The page warns whoever makes the change (CAL-077).
2. Callora launches without GoHighLevel. Its "Connect" button is replaced by a "coming soon" note, and the integration is finished after launch, with a real GoHighLevel account (CAL-239, CAL-030). — Kavinda

## D-025 — 2026-12-27 — Overdue for 14 days: the Stripe subscription ends too
When Callora closes a customer's account after 14 days overdue (counted from the last failed payment attempt), it also cancels their Stripe subscription, so that they aren't charged for an account they can't use. Stripe is asked first: someone who has paid isn't closed. A customer who comes back needs a new subscription, and for now an operator helps them by hand (CAL-125). — Kavinda

## D-024 — 2026-12-27 — The deploy file, a test number, cancelled customers' numbers
1. `deploy.yml` checks the settings without printing them, keeps the details of a failed migration on the server, and always logs out of the image registry (CAL-244).
2. Once Callora's Twilio account is ready, one US test number may be bought for $1.15 a month, with one short test call to Kavinda's own phone. This doesn't turn on buying numbers for customers.
3. A cancelled customer's number is given back 30 days after their subscription ends (CAL-246). — Kavinda

## D-023 — 2026-12-27 — Phone numbers through Twilio, refunds, hidden call costs, the deploy check
1. Callora holds one Twilio account, and numbers are bought there and imported into Vapi. No number is bought until Kavinda has seen the prices and said yes (CAL-228).
2. Refunding a top-up in Stripe takes its credit off the customer's balance automatically (CAL-235).
3. What calls cost Callora is hidden from every customer page and data export (CAL-232).
4. `deploy.yml` checks `edge`, `core` and `io` before it reports success, and names no server (CAL-242).
5. The old leads report, which held real businesses' contact details, and the old `Jenkinsfile` are deleted. Git's history still has both; cleaning that is a separate decision.
6. The mail server's settings come from the admin page, so Callora's own emails can start after the next deploy (CAL-074). — Kavinda

## D-022 — 2026-12-27 — Where Callora calls at launch, invitations, the qualified-lead email
1. At launch Callora calls numbers in the US, Canada and Singapore, on every plan, and no others, always within calling
   hours in the time zone of the person called (CAL-173). The lawyer confirms the hours and the rules on consent.
2. Nobody is emailed a calendar invitation for a meeting booked during a call (CAL-202 stays off).
3. The customer's own admin gets an email when the AI marks a lead as qualified after a call, at most once per call
   (CAL-177). — Kavinda

## D-021 — 2026-12-27 — Calls after a deleted step, reply texts, late results, demo calls
1. People waiting at a deleted sequence step go on to the next step, so they get the later calls and emails (CAL-147).
2. The text of replies is fetched from Resend before cold email is switched on, so that "remove me" is noticed. This uses
   some Gemini requests, within each customer's limits (CAL-031; replaces the parking of 2026-11-28).
3. A call result that is found within 24 hours counts like one that arrived on time: people who didn't answer become due
   again, but are only called when the customer presses Start or "Run follow-ups" (CAL-210).
4. After a demo call of which we never learned whether Vapi placed it, the customer may call that number again after 15
   minutes, by pressing the button (CAL-208). — Kavinda

## D-020 — 2026-12-26 — Turning an automation off stops its remaining emails
Turning an automation off stops all its unsent emails, also for people who are partway through it; an email being sent at
that moment may still arrive. Turning it back on doesn't restart those people: it applies only to new ones. The page
says beforehand how many people are partway through. Built with CAL-201; automations stay switched off. — Kavinda

## D-019 — 2026-12-26 — Customers change plan in Callora
Callora gets its own "change plan" button (CAL-205), because Stripe's portal can't change a subscription that has usage
prices. It shows the price difference first, and an upgrade charges that difference straight away. — Kavinda

## D-018 — 2026-12-26 — Production settings
The production compose files get the settings of CAL-069, and are merged after checks and security review. After the
next deploy campaign calls and lead searches work and cost money, within plan limits, spend caps and the do-not-call
checks. Campaign calls also need consent on record, which nothing in the product stores yet (CAL-095). Emails stay off, and signup buys no phone numbers until Vapi's price is checked. — Kavinda

## D-017 — 2026-12-26 — Green pull requests may be merged; lead searches approved
Kavinda: "You can also merge any PR that's green". This widens D-010: the main session may now also merge a green
pull request that has a migration, and then says what the deploy needs. The security review stays a step before every
merge. Anything that starts new calls, emails or charges, and product or legal decisions, is still asked first.
Also approved: "Find Leads" works (CAL-193). Customers' searches cost money at Google, within each customer's limits
and spend cap. — Kavinda

## D-016 — 2026-12-26 — Launch rules, phone numbers and email rules
Kavinda approved all 14 recommendations of the main session.

Launch (CAL-037, CAL-174, CAL-180):
1. Calls, lead searches and AI features are refused while the spending check fails or billing is down.
2. Transcript search is switched off for launch.
3. People who didn't answer may be called again, up to the campaign's maximum. D-012's conditions still apply.
4. Signup may buy a phone number, once Kavinda has checked Vapi's monthly price. That check is still open.
5. The webhook "test" and "redeliver" buttons, and customers' webhooks, really send.

Phone numbers (CAL-097):
6. An opt-out with an extension blocks the whole number. Leads with an extension are not called.
7. Unclear formats such as `001…` and `+44 (0)…` are refused in lead lists, not converted.
8. The Blacklist applies to every call, including demos and outreach.
9. A spoken opt-out replaces the older source and date. A lawyer still has to confirm what proof to keep.
10. The Blacklist holds at most 10,000 entries per organisation.

Email, once it is switched on (CAL-169). This switches nothing on:
11. Cold and outreach email that certainly wasn't sent is tried again every 30 minutes, but only once CAL-188 is fixed, because each try uses up spending cap.
12. Automations only branch forward.
13. A campaign is paused, not failed, when the email allowance runs out.
14. Emails with an unknown result are not billed as overage.
— Kavinda

## D-015 — 2026-12-26 — Customers' sender domains can become verified
Approves PR #45 (CAL-126, question P1 of its plan): a customer's own domain becomes ready once Resend confirms it, and is checked every
day. Cold email itself stays off; `COLD_EMAIL_SENDING_ENABLED` is not part of this. — Kavinda

## D-014 — 2026-12-25 — Payment-failed email, and payment reminders beyond the allowance
Customers get an email when a payment fails (CAL-143). Payment reminders go out even when the monthly email allowance is used up,
and don't count towards it (CAL-136). This does not start dunning (CAL-111) and does not cover the suspension email (CAL-138). — Kavinda

## D-013 — 2026-12-25 — Overdue customers can pay their invoices on Stripe's page
An admin of an overdue organisation sees the unpaid invoices and pays them on Stripe's page. Paying also keeps the subscription
renewing. Approves PRs #39 and #40 (CAL-071, question Q5 of its plan). The plan's other questions are still open. — Kavinda

## D-012 — 2026-12-25 — Uncertain calls, postponed calls and email campaigns
For CAL-081 and CAL-037, as recommended by the main session:
- If the app stops and we can't tell whether a call or email went out, the person is not contacted again. They are marked for the customer to check.
- That uncertain attempt still counts towards the customer's usage, because the vendor may have charged us.
- Calls postponed by calling hours may start working, but only once CAL-081 prevents repeats and every check runs again just before dialling.
- Email campaigns and automations stay off at launch, with a clear message, until they have an unsubscribe link and a postal address. — Kavinda

## D-011 — 2026-12-25 — Customer data deletion, first part (CAL-070)
Approved to build in two PRs, as recommended by the main session:
- When an admin confirms deletion, call transcripts, summaries and lead notes are erased for good, with the data listed in the plan. Opt-out and
  consent records, invoices and logs are kept until their retention periods are decided (L1, L2, L5, L6 in the plan).
- While a deletion is unfinished, everyone in the organisation is locked out, except an admin on the data page.
- A payment made just before deletion is not refunded automatically. An operator decides.
- Only deleted organisations release their phone numbers. Other cancelled customers keep theirs until that is decided. — Kavinda

## D-010 — 2026-12-25 — The main Claude session may merge its own PRs, within limits
It may merge a PR it opened to `main` when CI is green, the security review passes and the PR has no migration. It asks Kavinda first about
anything that starts new calls, emails or charges, and about product or legal decisions. PRs with a migration are still merged by Kavinda. It
works through the backlog in order without waiting. This changes "only the human merges" in D-002; deploys, force-pushes, branch deletion
and the other limits in CLAUDE.md §7 stay with the human. — Kavinda

## D-009 — 2026-12-25 — GoHighLevel workflow action and embedded page stay closed until rebuilt
Both public routes skipped authentication, and adding a check is not enough (CAL-068). HighLevel documents no signature for workflow
calls, and nothing it documents produces the HMAC our embed route checks (its documentation as read on 2026-12-25 by the researcher).
The workflow action can't queue a call today anyway: `services/campaign-service/src/routes/internal.ts:25` builds a job id that BullMQ
rejects (read, not run). Close both now and rebuild as a separate backlog item, expected to use a per-connection secret sent as a header
from HighLevel's Custom Webhook action, and HighLevel's encrypted user context for the page. No switch reopens them. — Kavinda

## D-008 — 2026-12-25 — A bounce with a missing or unknown type does not suppress
D-005 did not cover it. Such a bounce changes nothing and logs one warning (CAL-033). A tenant can't undo a wrong suppression, and a
bounce is not an opt-out. The risk is that a change in Resend's payload would quietly stop bounce suppression, so CAL-030 needs a check
with real events and an alert on the warning. — Kavinda (accepted by merging PR #17)

## D-007 — 2026-12-24 — A bounce we can attribute suppresses only for the sending organisation
When our own rows show which organisation sent a bounced email, only that organisation is suppressed from mailing the address (CAL-038).
A bounce we can't attribute, and every complaint, suppresses for everyone. One tenant's bounce can't block another tenant's contacts;
the accepted cost is that another tenant may mail a dead address, which hurts shared sending domains. A bounce is not an opt-out, so no
consent rule depends on this. Can be widened later without a schema change. — Kavinda (accepted by merging PR #14)

## D-006 — 2026-11-28 — Attribute inbound cold-email replies by a signed reply token
Each cold send's Reply-To carries `r-<sendId>-<hmac>@<reply domain>`, and the inbound webhook attributes a reply only through a valid
token (CAL-032). Resend's inbound webhook has no headers or body and the From address can be forged, so the reply address is the only
signal a forger can't fake. Where a tenant set their own reply-to, it stays first and the token address is added second. Where none is set, the sender's From mailbox stays first (today's reply destination) and the token
address is added second, so tenants who read replies in their sending mailbox keep receiving them, opt-outs included. A reply does
not have to come from the recipient's own address. The reply domain is set at deploy (`COLD_EMAIL_REPLY_DOMAIN`); unset keeps today's
Reply-To and replies are recorded as unmatched. — Kavinda

## D-005 — 2026-11-28 — Resend webhooks suppress only permanent bounces and complaints
`email.bounced` with `data.bounce.type` "Permanent" and every `email.complained` add a suppression. `email.delivery_delayed`
and Transient/Temporary/Undetermined bounces do not: they are routine deferrals (e.g. greylisting) and would permanently lose
good addresses. Implemented by CAL-033, which must land before CAL-030 turns on production delivery. — Kavinda

## D-004 — 2026-11-28 — Frontend lint is non-blocking in CI for now
~220 existing ESLint errors. CI reports them but doesn't fail until CAL-008 cleans them up.
New code must not add lint errors. — Kavinda

## D-003 — 2026-11-28 — Keep Gemini (hosted) for lead scoring and qualification in production
Local models are used for dev/tests only. Cost per qualification on `gemini-2.5-flash-lite` is a fraction
of a cent, the VPS has no GPU, and accuracy on messy transcripts matters. Revisit with the eval set from
CAL-007 if volume or data-residency needs change. — Kavinda

## D-002 — 2026-11-28 — Adopt the agent software factory
Roles and pipeline in `docs/factory/WORKFLOW.md`. Only the human merges to `main` and deploys. — Kavinda

## D-001 — 2026-11-28 — No automatic production deploy on push to `main`
`deploy.yml` now runs only via manual `workflow_dispatch`, so merged agent work can't reach the VPS by
accident. Re-enable once the product is live and staging exists. — Kavinda

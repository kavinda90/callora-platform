# CAL-261 security review: monthly limits for searches, AI and email

**Verdict: PASS WITH NOTES.** It can be merged. There is one medium finding and there are six low ones; none is a way around a limit or into another customer's data.

Branch `cal-261-plan-limits`, commit 99de036, reviewed 2026-12-29 against `origin/main`.
Checked by reading the code. Two root test files were run (`org-blocked-shared`, `blocked-org-guard`: 95 tests passed); the other suites were not repeated. No vendor was contacted and no `.env` file was read. The generated Prisma files were left out.

## 1. Is the limit asked before the cost?

| Path | Limit first? | What happens when it is used up |
|---|---|---|
| Lead search (`/internal/scrape`, the only caller of `findLeads`) | Yes, then the spend cap, then Google | 429. The page gets "Your plan has no lead searches left this month." |
| Lead scores after a search | Yes | Scores are worked out without AI |
| Judging a call (`/internal/qualify`) | Yes | No summary or verdict: finding 1 |
| Nightly call scores, coaching, prompt tests, transcript search (switched off) | Yes, and again before each further request | Left out, or shown as failed or refused |
| Cold email opening line, sorting of replies | Yes | Sent without the line; replies are sorted by words |
| Email campaigns, cold email, sequences | Yes, taken in the same transaction as the claim | Paused with a reason |
| Automations | Yes, same way | The email is left out: finding 2 |
| Test email | Yes | 429 with an explanation |

## 2. Can a customer send their own email past the limit?

No.

- `evenIfBlocked` is used only in `services/notification-service/src/routes/send.ts:156`. A root test guards that.
- That route needs the internal token in the io bundle, and sends only fixed templates.
- Customers' campaigns, sequences, automations and test emails use `chargeInTx` or `meterAndCharge` without the option.
- A customer's admin can cause one such email to an address of their choice: the team invitation. Its text is fixed, and a customer can make at most 30 invitation changes an hour, within the plan's number of people.
- An organisation being deleted is still refused.

## 3. When AI is used up in the middle of a month

- **Opt-outs keep working.** Clear requests in a reply are recognised before AI is asked. Without AI, looser words count too, so more people are taken off, not fewer. Opt-outs in calls don't use Gemini.
- **Replies** still stop further messages. An interested reply gets no task or deal, and an out-of-office reply doesn't restart the sequence. A reply is judged once, so this isn't made up for later.
- **Calls** are still made and recorded, but not judged: finding 1.

## 4. The other questions

| Question | Result |
|---|---|
| Paused campaign next month | Doesn't start by itself. The customer presses Resume, and the message says so. Nobody is skipped or emailed twice |
| Admin route | Super-admin only. Change and audit row are saved together, with the whole old plan and the fields that were sent. Null: no limit. Left out: unchanged, or no limit on a new plan. 0: nothing allowed |
| Trials | Keep their own limits. The FREE plan has no numbers, as planned |
| Moving to a higher plan | The new limit counts at once; what was used stays counted |
| Moving to a lower plan | Finding 4 |
| Races | Emails: none, one database statement decides. Searches and AI: finding 5 |
| Tenant isolation, secrets, webhooks, off-limits files | Not touched |

## Findings

### 1. Medium: calls aren't judged once AI is used up, and the customer isn't told
`services/campaign-service/src/workers/callCompletedWorker.ts:153-158`

After a 429 the claim is given back and the job ends as done. The lead stays "called", without summary, verdict or email about a qualified lead. Nothing judges the call later, also not next month or after a credit.

*Example:* a Starter customer runs many prompt tests, up to 100 AI requests each, and uses up the tokens on the 20th. Their campaigns go on calling and using up calls until the 31st, and interested people aren't marked.

The code isn't new: the spend cap could already cause this. Now a paid plan's limit can too.

*Fix, as a backlog item before go-live:* show on the dashboard that AI is used up, and judge the missed calls when there is room again. Keeping part of the tokens for judging calls would also help.

### 2. Low: automation emails over the limit are lost
`services/notification-service/src/lib/email.ts:246`

The email is logged as `QUOTA_EXCEEDED` and the run goes on to its next step. Campaigns and sequences pause instead. *Fix:* pause the runs too, or tell the customer.

### 3. Low: customers can't see the AI and email limits beforehand
`frontend/src/components/marketing/Pricing.tsx`, `frontend/src/app/(marketing)/pricing/page.tsx`, `frontend/src/components/choose-plan.tsx:43`

What the website says is true: 150 and 750 searches match the numbers in the seed. But the limits for AI and email are named nowhere, and the billing page doesn't name searches either. A customer first learns of them when something stops. *Fix:* name all three where a plan is chosen, and show what is used.

### 4. Low: the month is the calendar month, not the paid month
`shared/src/quota/index.ts`, `currentPeriod`

- Searches made in a trial count in the first month of a plan. A trial's money pays for at most 30, so a new Starter customer may have 120 left instead of 150.
- A lower plan starts with the next paid period. Someone who used 500 searches on Pro and moves to Starter on the 15th has none until the 1st.

Calls and leads already work this way. *Fix:* none needed now; support should know it, and an operator can credit usage.

### 5. Low: requests at the same moment can pass the last bit of a limit
`shared/src/quota/gemini.ts`, `assertPlanLimitLeft`

The limit is read first and the use is counted after the answer. A search that gets no answer in 10 seconds isn't counted either, though Google may bill it. The spend cap is reserved before each request and bounds both. The backlog already has the first part.

### 6. Low: the plan's numbers can be missing without anyone noticing
`services/platform-service/src/routes/plans.ts:22`, `docs/ops/CLIENT_ONBOARDING_CHECKLIST.md:34-38`

- Plans that already exist have no limits until someone sets them. Only the plan document says so, not the checklist used at go-live.
- A misspelt field name is dropped, and the route still answers 200.
- The admin page of the plans doesn't show the three numbers.

*Fix:* add the step to the checklist, refuse unknown fields (`.strict()`), and show the numbers.

### 7. Low: some comments and documents aren't quite right
- `docs/plans/CAL-261-plan-limits.md:12` and `shared/src/quota/index.ts:357` say our own emails are counted. Payment emails are never counted, and password, welcome and address-check emails are sent without an organisation, so they aren't either. In practice the invitation and emails sent by an operator are.
- For the same reason, a used-up limit couldn't have stopped a password reset that the customer asks for on the sign-in page, as the comment and the backlog say.
- `send.ts:82-86` still describes a refusal because of the monthly limit. It now happens only without a subscription.
- D-033 is named here, but is only on `cal-122-large-downloads`. Merge that branch too, or the reference leads nowhere.

## Summary for Kavinda

The limits you approved are in place and are asked before Google is paid or a customer's email goes out. Customers can't use our own emails to get around them, and people who ask not to be contacted are still taken off when AI is used up. The branch can be merged. One thing should be settled before real customers use Callora: when a customer's AI is used up, their calls go on, but nobody is marked as interested, and the customer isn't told. When the plans are in the live database, check that the three numbers are set for Starter and Pro.

## After the review (main session)

Not rechecked by the reviewer.

- 1, 2, 3, 4: CAL-287. 5: in CAL-261's open row.
- 6: the checklist has the step, the admin's Plans page shows the numbers and the admin route refuses unknown fields.
- 7: the comments, the plan and the backlog are corrected. PR #189, with D-033, is merged first.

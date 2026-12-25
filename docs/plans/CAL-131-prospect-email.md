# CAL-131 — Email to prospects follows the rules, and our own email always arrives

Covers CAL-131, CAL-053, CAL-054 and CAL-136.

needs-approval: Q1 (CAL-136 lets reminders through that are skipped today). Q2 to Q5 are product and legal questions · type: compliance, security, bug ·
owner: architect, then backend-dev, frontend-dev, qa · services: calling, notification, frontend · migration: none · new dependency: none

## Spec

**Problem.** `/internal/send-email` carries our own email to customers and, from the call assistant, email to prospects. So each side gets the other's
rules. A prospect can be mailed with no suppression check, quota or spend cap, with the address and template chosen by the model during a phone call.
A payment reminder can be skipped because the customer has used up their own email allowance. Two other paths to an outside address skip rules too.

**User story.** As a prospect, I get no email from a phone call that nobody checked, and none after I opted out. As a customer, our account and payment
email reaches me whatever my plan or status, and doesn't use my allowance. As the operator, a caller can't steer our assistant into sending email in our name.

**Goal.**
1. `/internal/send-email` carries only our own email, with our own templates.
2. The AI sends no email during a call. It is told so.
3. Nothing to an outside address goes out when a check that applies to it refuses or can't be run.

### What happens today
Read in this worktree (main at ff74f66). Nothing was run.

**The call assistant's `send_followup_email`** (`services/calling-service/src/services/callTools.ts`)
- The tool is offered on every live call (`callTools.ts:720-734`, `services/vapi.ts:347`). `template` is free text. `recipientEmail` beats the lead's address (`callTools.ts:481`).
- It posts `template`, `to` and `data`, with the organisation id **inside `data`** (`callTools.ts:492-496`). The route reads it only at the top level (`routes/send.ts:82`, `:91`), so there is no deletion check, meter or quota in the route. No suppression or spend cap either. Only the blocked check before it applies (`callTools.ts:475`, CAL-124).
- The two names the model is given, `qualified_lead` and `pricing_followup` (`callTools.ts:729`), don't exist. The route answers 400 (`send.ts:86-89`). We have no follow-up template for a prospect.
- **So no intended follow-up email is sent today, but other email can be.** Any real name is accepted: `welcome`, `qualifiedLead`, `trialExpiry`, `passwordReset`, `verifyEmail`, `weeklyCoaching`, `dunning`. They go to any address, in our design, from our address. The tool doesn't declare `data`, but the handler forwards it if the model sends it, so links in them can be chosen.
- **Worse:** the template is looked up as `templates[template]` with no own-key check (`send.ts:86`). `constructor` passes, and returns `data` itself (`send.ts:92`), so `data.subject` and `data.html` become the email. That is any text to any address. This follows from how JavaScript objects work; it was not run.
- The model is steered by what the person on the phone says.

**Our own email** (`services/notification-service/src/routes/send.ts`)
- Only payment reminders and operator sends pass `organizationId` at the top level, so only they are metered (`send.ts:111-115`).
- **Payment reminders** (`required: false`): allowance used up, or no subscription (`shared/src/quota/index.ts:326`), gives 200 `skipped: true` (`send.ts:143`). A `QUOTA_EXCEEDED` `EmailLog` row is written (`send.ts:121-131`), but `dunningWorker.ts:205` only looks for a non-2xx answer, so no service log says it was skipped. The dunning state records the email as sent (`dunningWorker.ts:119`).
- **Operator sends** (`required: true`): the same cases give 429 and a log row (`send.ts:135-141`). They are refused openly, not skipped. CAL-136's row says otherwise.
- Both use up one unit of the customer's allowance when sent.

**Test sends** (`routes/emailMarketing.ts:389-431`): the customer's subject and HTML go by SMTP to any address typed in. No suppression, meter, quota or spend cap, no unsubscribe link and no postal address. The log row stays `PENDING` (`:414`).

**`sendTenantEmail`** (`lib/email.ts`): if the suppression check throws, it sends anyway (`:130-132`). If the meter fails for a reason other than quota, and the organisation isn't blocked, it sends uncounted (`:163-166`).

**Also found**
- The anomaly check's "you were suspended" email uses the template `org_suspended_anomaly` (`platform-service/src/risk/anomalyWorker.ts:69`), which doesn't exist. It is never sent (400).
- Nothing in the services holds or adds a sender's postal address. Cold email has an unsubscribe link and header (`lib/coldEmailRender.ts:170`) but no address (by search).

### Every caller, and the rules that should apply
"Deleted" means `gdprDeletedAt` is set (CAL-070). "Blocked" means `PAST_DUE`, `SUSPENDED` or `CANCELED` (CAL-124). "Required" means no plan, quota, suppression or status may stop it.

**`/internal/send-email`** (paths under `services/`)

| Caller | Email | To | Org passed | Suppression | Quota | Spend cap | Blocked stops it | Deleted stops it | Required |
|---|---|---|---|---|---|---|---|---|---|
| `auth-service/src/routes/auth.ts:317` | password reset | customer | no | no | no | no | no | by erasure, see below | yes |
| `auth.ts:129`, `:248`, `:280` | verify email | customer | no | no | no | no | no | by erasure | yes |
| `auth.ts:141` | welcome | customer (new) | no | no | no | no | no | new account | no |
| `billing-service/src/routes/billing.ts:602` | payment failed (**never sent today**: the template `paymentFailed` doesn't exist, CAL-143) | customer | no | no | no | no | no | yes, caller (`billing.ts:599`) | yes |
| `billing-service/src/workers/dunningWorker.ts:190` | payment reminders | customer | yes | no | no (**today yes**) | no | no | yes, caller and route | yes |
| `campaign-service/src/workers/trialExpiryWorker.ts:59` | trial ending | customer | no | no | no | no | no | yes, caller (`:38`) | yes |
| `campaign-service/src/workers/coachingDigestWorker.ts:70` | weekly digest | customer | no | no | no | no | yes, caller (`:147`, `:168`) | yes, caller | no |
| `campaign-service/src/workers/callCompletedWorker.ts:42` | qualified lead | customer | no | no | no | no | no | yes, caller (`:84`) | no |
| `platform-service/src/risk/anomalyWorker.ts:65` | suspension notice (never sent today) | customer | no | no | no | no | no | yes, caller (`:87`) | yes |
| `platform-service/src/routes/emails.ts:93` | operator send | whoever the operator types: us or a customer | optional | no | no (**today yes**) | no | no | yes, when an org is given | yes (`required: true`) |
| `calling-service/src/services/callTools.ts:489` | AI follow-up | **prospect** | only inside `data` | **yes** | **yes** | **yes** | yes | yes | no, **stays off** |

**`sendTenantEmail`** (one caller) and the other direct SMTP send

| Caller | Email | To | Suppression | Quota | Spend cap | Blocked stops it | Deleted stops it | Required |
|---|---|---|---|---|---|---|---|---|
| `notification-service/src/workers/emailAutomationWorker.ts:96` | automation step | **prospect** | yes, **fail closed** | yes, **fail closed** | yes (missing: CAL-128) | yes | yes | no |
| `notification-service/src/routes/emailMarketing.ts:422` (`sendEmail`) | campaign test send | **any typed address**; after this item, the organisation's own users (Q3) | yes (missing) | yes (missing) | yes (missing) | yes | yes | no |

A prospect also needs an unsubscribe link and the sender's postal address. Neither path above has them. D-012 keeps automations off at launch until they do (CAL-127).

**Deleted organisations and account email.** Password and verification email name no organisation, so the route can't check. By the CAL-070 plan, deletion anonymises the users and removes their reset tokens, so their old addresses match no account. While a deletion is unfinished, an admin can still reset a password to reach the data page (D-011). This item changes neither.

### Acceptance criteria

**The AI follow-up email (CAL-131, CAL-053)**
1. `send_followup_email` answers `ok: false` with a message that says no email was sent, that none can be sent during a call, and not to promise one. It makes no request to notification-service, Resend, SMTP, the meter or the spend cap. Tested with `qualified_lead`, `passwordReset`, `constructor` and no template; with and without `recipientEmail` and `data`; with and without an address on the lead; and for an `ACTIVE`, `TRIAL` and blocked organisation.
2. A new call offers Vapi no `send_followup_email` tool. The other tools are still offered. An assistant that calls it anyway gets the answer in 1.
3. Each such request writes one `CallToolEvent` for the call's organisation. A demo call or a deleted organisation writes nothing, as today.

**Our own email (CAL-053, CAL-136)**
4. The route accepts only its own template names. `constructor`, `toString`, `__proto__` and `hasOwnProperty` get 400 and nothing is sent, also with `data.subject` and `data.html`.
5. A payment reminder and an operator send with an `organizationId` are sent when the allowance is used up, when there is no subscription, and for each blocked status.
6. They leave `emailsSent` unchanged and write no `QUOTA_EXCEEDED` row. The route calls no meter, so a meter failure can't stop them.
7. Password, verification, welcome and trial email, which name no organisation, go out as today.
8. For a deleted organisation the route sends nothing: 409 `ORG_CLOSED` when `required`, otherwise 200 `skipped`. If the lookup fails, or SMTP fails, it answers 500. All as today.
9. A test lists the files that call `/internal/send-email` and fails on a new one. `calling-service` is not on the list.

**Campaign test sends (CAL-054)**
10. A test send goes only to the address of a user in the caller's organisation, ignoring case (Q3). An outside address, or another organisation's user, is refused with a reason: nothing is sent and no usage is added.
11. An address suppressed for this organisation or for everyone is refused with a reason and logged as `SUPPRESSED`. A suppression that belongs to another organisation doesn't block it.
12. It is refused with a reason, and nothing is sent, when the allowance is used up, there is no subscription, the spend cap is reached, or the organisation is blocked or deleted.
13. A sent test adds one `EMAIL` unit. Its log row ends `SENT` or `FAILED`, never `PENDING`.
14. If the suppression, user or meter lookup fails, nothing is sent and the request answers with an error.
15. Manual, on a production build of the frontend: a refused test send shows its reason in the campaign wizard, not a generic error.

**Automation sends (CAL-054)**
16. If the suppression check throws, nothing is sent, no unit is added and no `SENT` row is written. The run stays at its step, is neither `COMPLETED` nor `FAILED`, and when the database works again the person gets that email once.
17. The same when the meter fails for a reason other than quota.
18. A suppressed address, a used-up allowance and a blocked organisation behave as today. The CAL-070 and CAL-124 tests of these sends pass unchanged.

**All**
19. No migration, no new dependency. Typecheck and `npm run test:all` pass.

Tests that expect today's behaviour must change, and only where it changes: `calling-service/src/__tests__/orgClosedWebhook.test.ts:86` and `orgBlocked.test.ts` (the follow-up email), `notification-service/src/__tests__/orgBlocked.test.ts:568-590` (our own email), `tests/blocked-org-guard.test.ts` (the sender list).

### Suggested split
| PR | Holds | Criteria | Waits for |
|---|---|---|---|
| 1 | Tool off, template names checked (CAL-131, CAL-053) | 1-4, 9 | nothing: it only stops email. First |
| 2 | Our own email unmetered (CAL-136) | 5-8 | Q1 |
| 3 | Test sends and automation sends (CAL-054), with the wizard message | 10-18 | nothing to build; Kavinda can change Q3 |

CAL-131's backlog row says to send the follow-up as the organisation's mail to a prospect. This spec turns it off instead, because we have no template, unsubscribe link or postal address for it (Q2).

`meterAndCharge`'s `evenIfBlocked` has one user, the route. After PR 2 it has none; whether to remove it from `shared/` is the architect's call.

### Out of scope
- A working follow-up email (Q2).
- Unsubscribe link, postal address and spend cap for marketing campaigns and automations (CAL-127, CAL-128), and switching them off with a message (D-012).
- Cold email's postal address (Q5), and the spend-cap check letting cold email through when billing is down (`lib/coldEmailBilling.ts:58-70`).
- The suspension notice (Q4).
- Retrying required email that failed. Today `auth.ts:45` ignores a non-2xx answer, the dunning state records a failed email as sent, and with no `SMTP_HOST` the route answers `ok` (`lib/email.ts:47-49`).
- The calendar invite from `book_meeting`: with a connected calendar, Google or Outlook invites the address the model gave (`callTools.ts:367`, `calendarSync.ts:322`), with no suppression check. The tool also tells the AI a confirmation email will follow (`callTools.ts:392`), with or without a calendar. Worth its own item.
- Who on the internal network can call `/internal/send-email`.

### Open questions for Kavinda

| # | Question | Recommendation | Until answered |
|---|---|---|---|
| Q1 | CAL-136 lets payment reminders go out that are skipped today (allowance used up or no subscription). OK to start sending them? | Yes. It is account email the customer must get, and nothing goes to a prospect. The app isn't live, so no one is mailed by the change itself | PR 2 is not merged |
| Q2 | Should the AI be able to email a prospect who asks for information during a call? | Not before launch. Later, as its own item: one follow-up template the customer writes and switches on; only to the lead's stored address, or one the prospect gave on the call and confirmed; suppression, quota, spend cap, unsubscribe link and postal address. It starts new email and needs a legal view on consent. The postal address needs a new field, so a migration | The tool is off |
| Q3 | May a test send go to an address outside the customer's own team? It carries their marketing text with no unsubscribe link or address | No. Only the organisation's own users | Own users only |
| Q4 | Should we fix the suspension notice that has never been sent? | Yes, as a small separate item. It starts a new email | Not sent |
| Q5 | Cold email has no postal address. Does it stay off at launch until it has one, like campaigns (D-012)? | Yes, unless legal advice says the customer's own text is enough. File it before go-live | This item doesn't change cold email |

## Log
- 2026-12-25 product-owner: spec written from reading the code; nothing run
- 2026-12-25 main session: PR 1 built (criteria 1-4, 9); new tests fail on the old code; follow-ups filed as CAL-138 to CAL-140
- 2026-12-25 main session: PR 3 (CAL-054, criteria 10 to 18) built; the wizard shows the reason of a refused test send (criterion 15 still needs a look in a browser)

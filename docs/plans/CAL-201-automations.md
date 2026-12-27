# CAL-201 — Automations are safe to switch on

The security review of CAL-169 PR 4 (`docs/reviews/CAL-169-4-security.md`) left five points and some Low ones that must be settled before
email automations are switched on. **Nothing here switches them on**, and nothing here starts a new email.

## Criteria
1. An automation email has the size limits of a campaign email. One that is too large ends its run at once, without another try.
2. Turning an automation off stops all its unsent emails, also for people partway through (D-020). An email being sent at that moment
   may still arrive. Turning it on again, however quickly, applies only to new people.
3. The page says how many people are partway through, and before turning off, that they won't get the rest.
4. A deleted automation or a deleted contact gets no further email.
5. An email goes to exactly one plain address, the same one the opt-out list was asked about. Trigger data can't replace it.
6. One customer with many due runs doesn't hold up another customer.
7. The page doesn't promise emails that no trigger can start.
8. An email that may have gone out is never shown as only failed or stopped (D-012), also after the 12th try.
9. `POST` and `PATCH /automations` never answer with the text of an error.
10. Kept: each email once at most (CAL-169), waits are never shortened, no address in the logs.

## Technical plan

### Approach
All server changes are in notification-service. Switching off stops the runs in the same transaction, and a new run is created under a lock
on its automation, so none can slip past. The claim looks at the automation and the contact once more. The timer queues runs in
turns, one customer after the other. The page gets a count and a notice. **No migration** (`EmailAutomationRun.status` is a `String`, schema line 817, and
`CANCELED` is already used by `crm-service/src/services/orgDeletion.ts:181-184`), nothing in `shared/src`, no dependency. **One PR:** the points
meet in the same three files, and the page needs the server's count.

Paths below are in `services/notification-service/src/` unless they say otherwise. Everything was read, not run; *inferred* is marked.

### 1. Size
| Where | Today | Now |
|---|---|---|
| `templateSchema` (`routes/emailMarketing.ts:1027-1034`) | `htmlBody` and `textBody` without a limit | `MAX_BODY` (500,000), as campaigns at line 81 |
| `validateAutomationSequence` (`routes/emailMarketing/automationSchema.ts:16`) | `subjectOverride` and a branch's texts without a limit | `subjectOverride` 998; the whole sequence 200,000 characters as JSON |
| `publicContext` (`lib/automationContext.ts:13`) | passes everything on | text cut at 500, numbers and yes/no kept, anything else left out. Used when a run is created and when it is read, so one change covers both |
| `runStep` (`workers/emailAutomationWorker.ts:190-193`) | `renderMergeTags` without `max` | `{ max: 1_000_000 }`, as `emailCampaignWorker.ts:256`; share the constant |
| Subject (same place) | `renderMergeTags`, so `&` is shown as `&amp;` | `renderSubject`, on the first 998 characters of the stored text (older drafts have no limit). This is also the automation part of CAL-190 |

`TooLargeError`: end the run as `FAILED`, only with a log line, not an error report, because each run of that automation does the same. First ask
`mayHaveSent` (point 6): if an earlier try may have sent this email, leave `content` null, and `sendTenantEmail` settles it as today.

### 2. Switching off
**One function for both routes** (`PATCH /automations/:id` and `/activate`, lines 1207-1266), in one transaction with a 30 s limit:
1. `updateMany` on the automation (id, organisation, `deletedAt: null`). This locks its row. Nothing changed: 404.
2. `active: false`: its runs in `RUNNING` **and `PAUSED`** become `CANCELED`. `PAUSED` too, so that a later "resume" can't bring them back.
3. A new `sequence`: count its `RUNNING` runs; any left: throw, which undoes step 1, and answer 409 as today. Counting after the
   lock also closes the gap in the review's first note.

The audit row gets the number of stopped runs. A second "off" finds none.

**`enqueueAutomationRun` (line 1272):** for each automation one transaction: `SELECT … FOR SHARE` with id, organisation, `active` and `deletedAt IS NULL`
(tagged `$queryRaw`), then create the run only if a row came back. Today it reads the active automations and creates the run
later, so a run could appear just after switching off and wake up when it is on again.

**Worker:** at the start of `runStep`, an automation that isn't active or is deleted ends the run as `CANCELED`. **Claim** (`lib/email.ts:202-208`): the check in the claim's
transaction also asks for `automation: { active: true, deletedAt: null }` and the same `contactId` as before (point 3).

| Race | What happens |
|---|---|
| Off, just before the claim | The claim finds no `RUNNING` run: no claim, no unit, no email |
| Off, just after the claim | That one email may arrive and is logged. `move` finds the run stopped (`emailAutomationWorker.ts:155-163`), so nothing follows |
| Off and on again at once | The second change waits for the first. Stopped runs stay stopped |
| Trigger and off at once | Trigger first: "off" waits, then sees and stops the new run. Off first: the trigger waits, then finds the automation off (Postgres checks the condition again after waiting) |
| On, while the worker still holds an old copy of the automation | Every change of a run asks for status `RUNNING`, so a stopped run can't move |
| Two processes | The same rules: all of it is in the database. A job still in the queue finds nothing to do |

**A result nobody knows.** If a run is stopped while its email is with the mail server and the result stays unknown, the run says
`CANCELED`, and the customer isn't told to check (D-012). So `markUnknownSends` (`workers/emailSweep.ts:34`) gets a third statement like its
two others: a `CANCELED` or `PAUSED` run whose attempt for its current step (`stepKey`, organisation) is `UNKNOWN` becomes `UNKNOWN`. The page lists it then. If the
process was killed there is no `EmailLog` row for it; the attempt and the run are the record.

### 3. Deleted automation, deleted contact
**Both stop.** I see no real choice here, so this isn't a question for the owner.
- **Automation:** nothing in the app deletes one today: no route, no button. `deletedAt` counts as switched off in the worker, the claim and the
  trigger, so whoever adds a delete button only has to reuse the function above. A row that is really removed takes its runs with it
  (`onDelete: Cascade`, schema line 820).
- **Contact:** `crm-service/src/routes/contacts.ts:83` really removes the row, and the database sets the run's `contactId` to null (schema line 822), but
  `context.contactId` stays. So `runStep` takes `run.contactId ?? context.contactId`; if there is one and `contact.findFirst` (id, organisation) finds nothing, the
  run becomes `CANCELED`. The claim catches a deletion in between, because `contactId` has changed by then. No change in crm-service.
- **New effect:** a run whose contact belongs to another organisation is stopped. Today it is sent without the contact's name.
- **Deleted template:** stays as it is: that email is skipped and the run goes on (`emailAutomationWorker.ts:179-185`). Only the test is missing.

### 4. One plain address
- `plainAddress(value)`, new in `lib/automationContext.ts`: trimmed text, at most 320 characters, zod's `email()`; otherwise null. In the installed zod
  (3.25.76) that takes no name, space, comma or quotation mark. A few rare but valid addresses are refused too.
- `enqueueAutomationRun`: `email` and `contactId` go **after** the trigger's data. **Without a plain address no run is created**, only a log line without the
  address. Today such a run walks to `COMPLETED` without an email, and it would be counted as a person partway through.
- `runStep` (line 171) uses `plainAddress` too, for runs that are already stored. Null: skipped and logged, as an empty address today.
- `sendTenantEmail` gives nodemailer `{ name: "", address: to }`. It uses such an object as it is and doesn't parse it (6.10.1, `mime-node/index.js:1013-1026`).
  `sendEmail`, for our own emails, stays as it is.

### 5. Taking turns
`queueDueRuns` (`workers/emailSweep.ts:79-99`) becomes one parameterised raw query: due `RUNNING` runs, numbered within each organisation by due time
(`row_number()`), **ordered by that number, then by due time**, 500 at most. The number is also the job's BullMQ `priority`.
- **Why the priority too:** the 500 rows alone don't help. A job added last would still wait behind up to 499 of one customer's.
  With it, a customer's first due run goes ahead of everybody's second. It waits only for the four jobs being worked on.
- **No limit per customer:** a customer who is alone keeps the full speed. A fixed limit of 50 a minute would stretch 50,000 emails
  over 17 hours for no reason.
- The due time can have decimals (review, question 1), so read it as `numeric`, inside a `CASE` that first checks that it is a number: one bad
  row must not stop the query for everybody.
- Two processes queue the same job id, and the second adds nothing, as today.
- The query sorts all due runs once a minute. Fine at launch size (*inferred*). An index on the due time would be a migration, for later.

### 6. The Low points
- **12th try:** `mayHaveSent(organizationId, step)`: the step's attempt is `CLAIMED`, `UNKNOWN` or `ACCEPTED`. Used at lines 98-102 (which today leave out
  `CLAIMED`) and before `fail` at line 116. If true, the run stays for its next look, an hour later. The claim has expired by then, and the run ends as `UNKNOWN`.
- **`err.message`:** the three catches at lines 1162, 1240 and 1262 use `campaignFailed` (line 340).
- **Deleted template:** see the tests.

### 7. The triggers, and an honest page
What each trigger does today, also if the switch were on. `enqueueAutomationRun` has one caller in the whole repository.

| On the page | Where it happens | What starts | What is missing |
|---|---|---|---|
| A lead is qualified | `lead-service/src/routes/internal.ts:117-134`; also a sandbox call (`calling-service/src/services/vapi.ts:409`) | nothing | A lead has no email address of its own, only through a linked contact |
| A deal is won | `crm-service/src/routes/deals.ts:52,75`, or from GoHighLevel (`services/ghlSync.ts:385-387`) | nothing | The address is on the deal's contact and is optional. Saving the deal twice must not start it twice |
| A contact is added | `crm-service/src/routes/contacts.ts:57`, `services/ghlSync.ts:121`, `workers/coldReplyWorker.ts:48` | nothing | One sync could add thousands of people who never agreed to emails |
| A campaign finishes (an *email* campaign) | `workers/emailCampaignWorker.ts:399-412` | a run without an address, so no email. After this item: no run | Nobody has decided who should get it |

Connecting a trigger starts new emails, so it needs the owner's approval, a backlog item of its own, and a rule against starting twice for
one person: each run has its own claim keys. **Not built here.** `lib/marketingSwitches.ts` gets it as one more condition in its comment.

**Until then the page offers drafts, and says so.** `GET /automations` also answers `available` (the switch). While it is false:
- list and builder show: "Automations can't send email yet. You can save drafts, but you can't turn them on."
- the builder has no "Activate immediately", and the toggle of an inactive automation is disabled. An active one can always be turned off.
- the four triggers stay in the builder, for drafts. "A campaign finishes" becomes "An email campaign finishes".

The subtitle "Drip sequences triggered by CRM events." becomes "A series of emails that starts when something happens, such as a won deal."

### 8. The page when turning off
`GET /automations` gets `partwayCount`: per automation the number of **different addresses** in `RUNNING` runs, as a second raw query with the caller's
organisation. Runs whose contact is gone aren't counted (`contactId` null, but `context.contactId` set). The card shows "12 people are partway through."

Turning off first reads the number again (`getAutomation`, `frontend/src/app/actions/email-marketing.ts:303`) and then asks with `confirm()`, as other pages do:
"12 people are partway through. If you turn this off, they won't get the remaining emails, even if you turn it on again. An email being sent right now may still
arrive." With nobody partway through it doesn't ask. If the number can't be read, it asks without one: stopping must always be possible. Afterwards the card shows none.

### Changes by owner
| Task | Role | May touch |
|---|---|---|
| A | backend-dev, notification-service | `services/notification-service/src/`: `routes/emailMarketing.ts`, `routes/emailMarketing/automationSchema.ts`, `workers/emailAutomationWorker.ts`, `workers/emailSweep.ts`, `workers/emailCampaignWorker.ts` (only to share the constant), `lib/email.ts`, `lib/automationContext.ts`, `lib/mergeTags.ts` (constants), `lib/marketingSwitches.ts` (comment) |
| B | frontend-dev | `frontend/src/app/(dashboard)/email-marketing/automations/` (`page.tsx`, `list.tsx`, `triggers.ts`, `new/page.tsx`, `new/builder.tsx`); `templates/client.tsx`: a clear message above 500,000 characters |
| C | qa | the tests below |

**Order:** A and B can run at the same time with the two field names `available` and `partwayCount`. Then C, then the security review.

### Schema
None. Status values are text; `CANCELED` exists.

### Cross-cutting checks
- **Tenant:** both routes, the count and the lock filter by `organizationId` from the token or the run's row. The timer works for all organisations by design.
- **Opt-outs:** unchanged, in the claim's transaction, and now for exactly the address that is used.
- **Quota:** unchanged. **Spend cap:** still missing for automations (CAL-128), a condition for the switch, with CAL-127 and CAL-140.
- **Audit log:** turning off, with the number of stopped runs. **Secrets, webhooks, DNC:** not touched.
- **Logs:** ids and counts only.

### Tests that must change
| File (`services/notification-service/src/__tests__/`) | Why |
|---|---|
| `emailAutomation.test.ts`, `orgBlocked.test.ts:252`, `orgDeletion.test.ts:433` | They seed an automation without `active: true`, so its runs would now stop |
| `emailAutomation.test.ts:545`; in `tests/integration/repeat-emails.check.mjs` "another organisation's template, contact…" | Another organisation's contact now stops the run; keep the template and opt-out parts with a run without a contact |
| `emailAutomation.test.ts:564`, `:585`, `:610-641` | Raw queries: lock, timer, count. `lte` in `helpers/jsonPath.ts` may go |
| `orgBlocked.test.ts:270`, `orgDeletion.test.ts:457` | `to` is now an object |
| `emailCampaign.test.ts:535,551`; "a finished campaign triggers a run" in the integration check | No address, no run. Both unit tests must then watch the call of `enqueueAutomationRun`; the first would otherwise always pass |

### New tests
- **Off:** runs in `RUNNING` and `PAUSED` stop, those of another automation don't; both routes; audit row with the number; off and on: a stopped run stays, a
  new trigger works; steps can be changed in the same request as "off"; off between the check and the claim: no claim, unit or email.
- **Tenant (negative):** another organisation can't turn an automation off or stop its runs (404, nothing changed) by either route, and never sees its count.
- **Deleted:** automation with `deletedAt`; contact removed before a step, during a wait, and between check and claim: no email. Template deleted: that email is
  skipped and the next one goes out; the test must fail without `deletedAt: null`.
- **Address:** space around it (sent trimmed), a name, two addresses, empty, not text; trigger data with `email` and `contactId` is ignored; nodemailer gets
  an object; an opted-out address stays blocked in every accepted form.
- **Size:** each limit just under and just over; an email too large when built: `FAILED` on the first try, no error report; the same after an
  earlier try that may have sent: `UNKNOWN`; nested and very long trigger data; an old draft with an overlong subject.
- **12th try:** sent, but saving always fails: never `FAILED`, `UNKNOWN` in the end, one email.
- **Answers:** a database error on `POST` and both `PATCH` routes: `internal_error`, no text of the error.
- **Real Postgres and Redis, `repeat-emails.check.mjs`:**
  - "off" while the mail server holds the message: that one arrives, nothing after it. The same with a killed process: `UNKNOWN`, on the page.
  - "off" and a trigger at once, in both orders, then "on": no run is left that can send.
  - "off", "on" with two processes working: stopped people get nothing more.
  - 600 due runs of one customer and a later one of another: the other's email is among the first few. A bad `_next.at` stops nobody else.
- **Page:** the frontend has no tests; the security review reads it.

### Risks and rollback
- Turning off a very large automation changes all its runs in one statement. Above 30 s it is undone as a whole, and the customer sees an error (*inferred*: unlikely at launch size).
- It can meet the pause of a blocked organisation, which changes the same rows; Postgres may then end one of the two. The timer repeats its own; the customer clicks again.
- A saved template above 500,000 characters can't be saved again until it is shortened.
- Rollback: the previous image. It ignores `CANCELED` runs.

### Found, not part of this item
- The template routes and most list routes also answer with `err.message` (for example lines 1048, 1062, 1080, 1096).
- If the list can't be loaded, the page says "No automations yet." (`automations/page.tsx:13-16`).
- A contact with a deal probably can't be deleted at all: the deal needs it (*inferred* from schema lines 494-495).
- A run keeps the address it started with, also if the contact's address is corrected later. For the item that connects the triggers.

### Questions for the owner
Neither holds up this item.
1. **Should triggers be connected, and which first?** Recommended: as a backlog item of its own, after CAL-127, CAL-128 and CAL-140, starting with "a deal is won":
   few people, and they know the customer. "A contact is added" only with a rule on consent, because a sync can add thousands at once.
2. **Who should get the emails when an email campaign finishes?** Recommended: nobody. Remove that trigger when the others are connected.

## Log
- 2026-12-26 architect: technical plan, by reading the code; nothing was run.
- 2026-12-26 backend-dev: task A built (notification-service); typecheck, service tests and root tests run, nothing against a database or Redis.
- 2026-12-26 qa: task C. New unit tests (`__tests__/automationSafety.test.ts`) and real Postgres/Redis cases in `repeat-emails.check.mjs` (229 pass, 2 of them known failures); 2 Low bugs pinned: a trigger value cut inside an emoji (`lib/automationContext.ts`), and a switch-off of over 5 s makes a waiting trigger throw, so other automations get no run (`enqueueAutomationRun`). The page is untested.
- 2026-12-26 main session: both of qa's bugs fixed: a cut text never ends in half an emoji, and a trigger waits up to 35 seconds for a switch-off.

# CAL-179 security review: onboarding is told whether the phone number is ready

**Verdict: PASS WITH NOTES**

Branch `cal-179-provisioning-status`, commit d1efc20, reviewed 2026-12-27 against `origin/main`.
Buying stays off, no number can be lost or bought twice because of the new status, and nothing here
blocks the merge. **Fix findings 1 and 2 before `NUMBER_PURCHASES_ENABLED` is switched on**: until then
the job never reaches the code that writes `FAILED`.

*Run* = tried in a throwaway copy (stand-in vendors, private Postgres 17). *Read* = by reading only.

## Findings

### 1. Medium (before buying is switched on): after a failure the customer can't get back to "Try again"
`frontend/src/app/onboarding/_steps/ProvisioningStep.tsx:20`, `frontend/src/app/onboarding/wizard.tsx:41`,
`frontend/src/app/onboarding/_steps/PaymentStep.tsx` (`handleSubmit`), `services/auth-service/src/routes/me.ts` (`/provisioning/start`, `/retry`)

- The queue gives up after about 15 minutes (waits of 1, 2, 4 and 8). The page stops asking after 5, so it
  normally never sees `FAILED`. It then advises a refresh.
- After a refresh the wizard starts at the introduction again. The payment step calls `start`, which now
  answers 409 for `FAILED`, `PROVISIONING` and `READY`. The customer reads "Your payment went through, but
  we couldn't start your account setup" at every press, and never reaches the button that retries. The same
  happens when a subscription payment started the job before the wizard did, even if the number is `READY`.
- Before this change the status stayed `PENDING`, so `start` was accepted. The customer isn't charged twice:
  the first top-up is refused when credit was already added (`services/billing-service/src/services/topup.ts:143`).

*Run:* the 409 answers. *Read:* the pages and the top-up rule.
*Fix:* let the wizard open at the setup step when the status isn't `PENDING`, and treat 409 `ALREADY_STARTED`
as "go on to that step". Poll for longer than the queue tries. Do it with CAL-107.

### 2. Medium (before buying is switched on): two states without a way out for the customer
`services/auth-service/src/routes/me.ts` (`/provisioning/retry`), `services/calling-service/src/workers/numbersWorker.ts` (`provision`)

- **`FAILED` for more than 24 hours:** `retry` answers `RETRY_WINDOW_EXPIRED` and `start` answers 409. A
  customer who was blocked when the job ran also gets `FAILED`; if an operator reopens the account two days
  later, neither button works. Saving a card again happens to reset the 24 hours, because they are counted
  from `updatedAt`.
- **`PROVISIONING` with no job:** if auth-service stops between its claim and the queue, or the worker dies on
  its last try (or the queue drops a job that stalled twice), both routes answer 409 for ever. The plan names
  only the worker case and says that the daily job reports it. That job reports unfinished purchases, so a
  claim that never reached the queue is reported nowhere.

An operator's retry works in both cases, and so does a later subscription payment.

*Run:* the answers for `FAILED` after 25 hours and `PROVISIONING` after 100 hours; a blocked customer ending
in `FAILED`. *Read:* the crash points.
*Fix:* drop the 24-hour rule (the limit of 5 an hour stays), or let `start` accept `FAILED`. Let `retry` also
take a `PROVISIONING` row that hasn't changed for an hour; the lock and the saved purchase still allow one number only.

### 3. Low: the status can say `READY` with a number that was just released
`services/calling-service/src/services/numberProvisioner.ts:304-310` (`active`, called before the lock)

The first look for an active number is outside the lock and now also writes. If a release finishes between
that read and that write, the row says `READY` with the released number. The page then shows a number that
is no longer the customer's, and `start` refuses. One worker does one job at a time, so this needs two
processes, such as an overlap during a restart, and a customer who is leaving. The number itself is
released correctly, and a later purchase repairs the row.

*Run:* on Postgres, with the write held back: `READY` and the old number, while the number's row was `RELEASED`
and nothing was left at Twilio.
*Fix:* do the check and the write under the lock (also when buying is off), or let the write apply only while
the customer's `OrgVapiNumber` is `ACTIVE` with that id.

### 4. Low: the new tests miss most of what could go wrong
`services/calling-service/src/__tests__/numberProvisioner.test.ts`, `orgBlocked.test.ts`,
`services/auth-service/src/__tests__/provisioningGate.test.ts`

Of 24 deliberate mistakes 17 left the related tests green (*Run*). The ones that matter:

- the organisation filter removed from `numberReady`, `setupStopped`, the claim before a purchase, the release,
  or auth-service's way back to `FAILED`: one customer's event would change everybody's status;
- the vendor's error text written to `failureReason`, which the page shows;
- `READY` written outside the saving transaction;
- the retry's claim result ignored, and the way back to `FAILED` overwriting `READY`.

*Fix:* add a second customer to both CAL-179 tests and compare its row at the end; check the exact
`failureReason` after the last try; let the saving transaction fail once and expect no `READY`; start two retries at once.

### 5. Info: three of the six steps are never ticked
`services/calling-service/src/services/numberProvisioner.ts:229-245`

Nothing in the services sets `customer`, `paymentMethod` or `firstTopUp`, so a finished setup shows three of
six steps done. It also means that no other write to `steps` can be lost today. If billing starts to write
them, the read followed by a write here could drop one. *Read.* *Fix:* with CAL-107.

## The questions

- **Stuck, or ready without a number:** findings 2 and 3.
- **Can a status write break a purchase or release?** It can fail the job, but nothing is lost. *Run:* with the
  `READY` write refused by the database, the number stayed on record, the status became `FAILED`, and the next
  try finished with the same single number. In a release the status is part of the transaction that comes before
  any vendor request, so a failure there changes nothing (*Read*).
- **Purchases by someone who couldn't before:** no. `start` has the same checks as before (administrator, not
  blocked, business profile, saved card), and before this change the status was always `PENDING`. It is
  stricter now.
- **Races:** *Run* on Postgres, 60 random mixes of two jobs and a final failure, each followed by one more job:
  always `READY` and one number. A late failure can show `FAILED` for a while although another job is running;
  that job then sets `READY`.
- **Tenant isolation:** every new read and write is limited to one organisation. In auth-service it comes from
  the verified session. No finding beyond the missing tests.
- **What the page shows:** a fixed sentence, never the vendor's text; the number only when `READY`, from the
  customer's own row. The exception is finding 3.
- **`isAnotherOrgsNumber`** (`services/calling-service/src/routes/callConfig.ts:543`): it now finds ids in
  `TenantProvisioning` too, so it only refuses more. An id is stored only together with `READY` and is cleared on
  release, so an old id doesn't stay behind, except after finding 3, where it blocks and never allows.
- **Lock order:** the purchase and the release write in the same order, and the deletion and billing don't hold
  this row together with others. No deadlock found. *Read.*
- **Buying is off:** `NUMBER_PURCHASES_ENABLED` is `false` and unchanged. A retry then goes back to `PENDING`.
- No migration, no new secret, no change to files that are off limits.

## Tests run

calling-service 1193 passed, auth-service 283 passed, both typechecks clean. Root and frontend tests were not
run: the change doesn't touch them.

## Summary for Kavinda

This change tells the onboarding page whether a customer's phone number is being set up, ready or failed.
It is safe to merge: buying numbers is still off, and the new status can't cause a second purchase or lose a
number. Before buying is switched on, the page itself needs work. If the setup fails, a customer who
reloads the page can't get back to the "Try again" button, and after 24 hours only we, or a new
subscription payment, can restart it. They aren't charged twice. This fits with CAL-107, which already has to
repair the order of the onboarding steps.

## After the review (main session)

Fixed, not looked at again by the reviewer: 2, 3 and 4. 1 and 5 are part of CAL-107, which has to be done before buying is switched on.

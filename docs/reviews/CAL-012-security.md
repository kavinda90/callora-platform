# CAL-012 security review: tests for the plan's limits and the encryption of saved keys

**Verdict: PASS WITH NOTES.** Only tests and the backlog change, and nothing in them is or looks like a real key. But one test fails by chance about once in nine runs. Fix it before the merge, or it will block other pull requests at random.

Branch `cal-012-shared-tests`, commit 39b29e1 (PR 219), reviewed 2026-12-30 against `cal-311-image-size` (2e2562a).

Run: the root tests, where the test of finding 1 failed and the other 1,839 passed; `tests/secrets-shared.test.ts` 20 times, 3 of them with that same failure. All checks of PR 219 were green.

## What was checked

| Question | Result |
|---|---|
| Real or realistic keys? | None. Encryption keys are random for each run, the text is "a made-up key" or single letters, and `sub_x` is no real Stripe id |
| Are real rules tested? | Yes. The code in `shared/src` runs itself; only the database is imitated |
| Limits per kind of use | Up to the limit, one above it, a limit of 0, and no limit. The other counters must stay as they were |
| Months and customers | Last month's use and another customer's don't count, and the other customer's row isn't changed |
| Blocked, overdue or deleted customers | As in the code, including the exception for our own emails |
| "Two requests at once" | The header says that a real-database check shows this. True: nine at once with a limit of five, in `repeat-calls.check.mjs` |
| Encryption | A changed start value, check value or text is noticed, another key can't read it, and the same text is never saved the same way twice |

## Findings

### 1. Medium for CI, no security risk: a test that fails by chance

`tests/secrets-shared.test.ts:22-24`

The test saves the one-letter text "x" and expects that its byte doesn't appear anywhere in the saved value. That value has 29 random bytes, so an "x" is in there by accident in 10.7% of all runs (measured with 100,000 tries). The encryption is fine.

*Scenario:* CI fails about once in nine runs, for changes that have nothing to do with it. People get used to starting it again, and then a real failure is started again too.

*Fix:* check for the clear text only with the longer texts, or leave "x" out of that line.

### 2. Low: one name promises more than it shows

`tests/secrets-shared.test.ts:62`

"Text that was never encrypted is refused" is shown only for text that is too short. Longer text is refused as well, by the check value, but no case shows it.

*Fix:* add a longer text that was never encrypted and expect any error, or say "too short" in the name.

## Not covered, and not claimed

- The limits of a free trial in `assertWithinQuota`.
- That a former team member doesn't take a seat: the people in the test are all active.
- That reading a key uses this memory. `tests/key-access-log.test.ts` runs that code.

## Summary for the human

These tests check that customers can't go over their plan and that saved vendor keys are encrypted properly. They found nothing wrong, and they contain no real keys. One of them fails by pure chance about once in nine runs and must be corrected before the merge.

## After the review (main session)

Both fixed: one letter is no longer looked for among random bytes, and longer text that was never encrypted has a test. Run 40 times in a row without a failure. Not rechecked by the reviewer.

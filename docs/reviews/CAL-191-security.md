# CAL-191 security review: deleting a campaign that starts to send

**Verdict: PASS WITH NOTES**

Branch `cal-191-campaign-edit-race`, commit 7f7d936, reviewed 2026-12-27 against `origin/main`. The fix works. The one
finding is about missing tests and is older than this branch.
*Run* = tried in a throwaway copy. *Read* = by reading only. Paths are in `services/notification-service/src/`.

## Finding

### 1. Low (older): three protections have no test
`routes/emailMarketing.ts:253-255` and `:306-320`, `workers/emailCampaignWorker.ts:118`; tests in `__tests__/emailCampaign.test.ts`

The code is right today, but all 2660 tests stay green (*Run*) when I remove
- the organisation from the look-up in the delete route: one customer could then delete another's campaign;
- the organisation from the write in `changeCampaign`;
- "not deleted" from the worker's look-up: the job of a deleted campaign would then change it to `SENDING`. No email would
  go out, because the claim checks it again (tested).

*Fix:* delete another organisation's campaign and expect 404 and an unchanged row; run the job of a scheduled
campaign that was deleted and expect no email and an unchanged status.

## The questions

- **Tenant isolation:** the campaign is looked up with the organisation from the verified session, and the write now
  names the organisation again, which the old one didn't. *Read.*
- **Deleting or changing a campaign while it sends:** no longer possible through the routes. Delete, send, schedule, pause and resume
  write only if status and date are as they were read and it isn't deleted; editing excludes `SENDING` and `SENT` in the write
  itself. *Read.* As before, a paused campaign can be deleted while its last batch is still going out: that batch is
  finished and saved, and nothing follows. Deleting a whole customer also removes campaigns, on purpose.
- **Job of a deleted campaign:** does nothing. The worker looks for a campaign that isn't deleted, checks this again
  when it changes `SCHEDULED` to `SENDING`, before each batch and in the claim. *Read*; see the finding.
- **Does the new test prove the fix?** Yes. *Run:* it fails with the old code, when the result of the write is ignored, and
  when `changeCampaign` doesn't compare the status. It also checks that no deletion is logged and that a paused
  campaign can still be deleted.

## Tests run

notification-service 2660 passed, typecheck clean. Root and frontend tests were not run: the change doesn't touch them.

## Summary for Kavinda

If somebody deleted a newsletter in the same moment as it started to send, it disappeared from the page but could not be
paused any more. Now the deletion is refused and the newsletter stays visible. Safe to merge. Two small tests should be added.

## After the review (main session)

Two of the three tests are added: another organisation's delete, and the job of a deleted campaign. The organisation in `changeCampaign`'s write can't be tested through a route, because the look-up before it already names the same one.

# CAL-241 security review: change the text of a saved step or campaign

- **Branch:** `cal-241-edit-saved-text` at `23a40e9`, compared with `cal-221-plain-errors`
- **Date:** 2026-12-27
- **Verdict: FAIL.** The campaign editor can't get past its first step (finding 1). No tenant leak, script execution or compliance bypass was found. The step editors and their API change are fine to merge.

Paths: `N` = `services/notification-service/src`, `F` = `frontend/src/app/(dashboard)/email-marketing/campaigns`.

## Findings

### 1. High (blocks): the campaign editor returns to step 1 after every save
`F/[id]/edit/page.tsx:15` (`key={campaign.updatedAt}`)

`updateCampaign` calls `revalidatePath`, so Next.js renders the current page again in the answer to the server action. Every save changes `updatedAt`, so the key changes and React builds a new wizard at step 1.

Reproduced with the real page and wizard, a production build of Next 16.1.0, a headless browser and stub actions: "Next: Content" saved, then showed step 1 again, each time. Without the `key`, the same run went through all three steps and "Save campaign" sent only three PATCH requests, no send or schedule.

Result: the body and lists can't be edited. The setup fields are saved each time, also on a scheduled campaign, while the page looks as if nothing happened.

**Fix:** remove the key, or use `campaign.id`. Then walk through all three steps, and the test send, in a browser.

### 2. Medium (before campaigns are switched on): a scheduled campaign can go out half edited
`F/new/wizard.tsx:139`, `:182`, `:222`, `:439`

Each step saves at once to the live campaign, and so does "Test send". If the date arrives between steps, the new subject goes out with the old body, or the new text to the old lists. Leaving the page halfway also keeps the first changes, though the last step is the one labelled "Save".

**Fix:** for a saved campaign, keep the changes in the page and send one PATCH at the end. A smaller alternative is to require that a scheduled campaign is taken off its schedule before editing.

### 3. Medium (before campaigns are switched on): the API's lock can be passed while a campaign starts
`N/routes/emailMarketing.ts:201` (check) and the `emailCampaign.update` after it; older code, now used by this page

The status is read first, and the update then filters by id only. If the campaign starts in between, its text and its lists change while it is sending. The worker reads both again for every 100 people, so this can change who gets it. Nobody is mailed twice: `EmailSend` rows and claims prevent that.

The step routes have the same gap (`N/routes/coldEmailSequences.ts`, `N/routes/outreachSequences.ts`, PATCH `/:id/steps/:stepId`), with less effect: only text and waiting times.

**Fix:** put the allowed statuses in the update's own `where`, inside one transaction with the list change, and answer 409 if no row matched.

### 4. Low: the recipients of a partly sent campaign can be changed, without a trace
`F/new/wizard.tsx:222`, `N/routes/emailMarketing.ts:235`

- A paused campaign that has already sent can be given other lists. After Resume, the new people are mailed too. Decide whether that is wanted; if not, lock the lists once `sentAt` is set.
- The audit row is built from `rest`, without `listIds`, so a change of lists leaves a row that doesn't say so. **Fix:** add the list ids or their number.

### 5. Low: campaign audit rows hold text and email addresses
`N/routes/emailMarketing.ts:235`, `forAudit`

`EMAIL_CAMPAIGN_UPDATE` stores the values of subject, preview text, sender name, sender address and reply-to. Only the bodies are replaced by "changed". This is older code, but each edit now writes such a row. **Fix:** store field names, as the new step rows do.

### 6. Low: a step's plain-text version is not shown and becomes outdated
`frontend/src/app/(dashboard)/cold-email/sequences/[id]/StepsEditor.tsx` and `outreach/[id]/OutreachBuilder.tsx` (`StepForm`)

A step made through the API can have `textBodyTemplate`. The form neither shows nor changes it, so after an edit the HTML part has the new text and the plain-text part the old one. Steps made in the app don't have it.

**Fix:** show the field when it is set, or clear it when the body changes.

Related older gap: `N/lib/coldEmailRender.ts:136` adds the unsubscribe link only to the HTML part, not to this plain-text part. The unsubscribe headers are there. Add the link before cold email is switched on.

### 7. Low: selected lists after the first 200 are invisible
`F/[id]/edit/page.tsx:10`, `F/new/wizard.tsx:112`, `:585`

Such a list stays selected and is saved, but has no checkbox and is missing from the estimated reach. **Fix:** also show the campaign's own lists, which the campaign's answer already contains.

### 8. Low: gaps in the tests
Tried in a temporary copy, with `stepEdit.test.ts` and `tenantWrites.test.ts`:

| Change undone | Tests |
|---|---|
| Explanation, audit row, field names only, status lock (both step routes) | fail, as they should |
| Organisation removed from both step queries at once | **pass** |
| Audit row without organisation, or with another user | **pass** |
| Campaign lock for SENDING and SENT (whole notification-service suite) | **pass** |

**Fix:** test a step together with its own sequence, both from another organisation; check `organizationId` and `actorId` in the audit row; test the campaign lock. Nothing tests the wizard, which is how finding 1 was missed.

## The questions asked

1. **Tenant isolation: good.** Campaign, step and list ids are checked against the organisation in the verified token, on loading and saving. The step must also belong to the sequence in the URL. `apiUrl` keeps a crafted id inside the API.
2. **Starting or repeating: good by default.** An edit starts on "Save", which only sends PATCH. A paused campaign has no send choice, and a scheduled one keeps its date. Sending and sent campaigns are refused by page and API. Two clicks on send start one run (`changeCampaign`). Step claims use the step's order, so new text repeats no email. Exceptions: findings 2, 3 and 4.
3. **Saved values:** reply-to, preview text, plain text and lists are filled in and saved again. Deleted lists are left out; the worker ignores them anyway. If loading the lists fails, the page shows an error and saves nothing.
4. **Scripts: none run.** The preview's `sandbox` has no `allow-scripts`, and step text is shown as plain text. `allow-same-origin` (`F/new/wizard.tsx:537`) isn't needed and can go. The preview does load remote images.
5. **Step audit rows: good.** Field names only, with the organisation and user from the token.
6. **Compliance: not weakened.** The unsubscribe link is added at send time, suppression is checked again, and the sender's domain must belong to the organisation when saving and be verified when sending. The edit can't change a step's kind in the app, and calls still go through calling-service.

Small difference from the plan: a finished sequence hides its buttons without saying why; only a running one shows a text.

## Not checked
- The step editors in a browser; for them I only read the code.
- Finding 3 with a real database; it comes from reading the code.
- The gateway, real Resend or Vapi behaviour, and how mail programs show the emails.
- The parent branches, and the generated Prisma files that are changed but not committed in this worktree.

## Summary for the human
Changing the text of cold email and outreach steps is safe and works in the API tests. Changing a campaign doesn't work yet: the page goes back to its first step after each save, because of one line. Fix that line and try the page in a browser before merging. Campaigns are still switched off, so findings 2 and 3 can hurt nobody today, but both should be fixed before campaigns are switched on. An edit doesn't send anything by itself and doesn't get around unsubscribe, suppression or sender rules.

## After the review (main session)
1. The wizard has no key that a save changes.
2. A saved campaign is changed with one request at the last step. The test send carries the page's text and saves nothing.
3. Campaign and step updates have the allowed statuses in their own filter; a campaign's lists change in the same transaction. Tests start the work between the check and the write.
4. Open, a product decision: whether a partly sent campaign may get other lists. The audit row now has the number of lists.
5. Campaign audit rows hold field names only.
6. An edit of a step's text clears its own plain-text version. The missing link in that version is older and stays open, before cold email is switched on.
7. The campaign's own lists are always shown.
Tests for the organisation filter, the audit row's owner and the campaign lock are added.

## Recheck
- **Commit:** `74c53d9`, 2026-12-27
- **Verdict: PASS WITH NOTES.** This replaces the FAIL above. Findings 1, 2, 3, 5, 7 and 8 are fixed. Of finding 4 the product decision is open; of finding 6 the older missing link. There is one new note.

### New note (medium, usability): "Back" from step 2 drops what was typed there
`F/new/wizard.tsx`, Step2Content (`onBack={() => setStep(1)}`)

The body and plain text go into the wizard's own state only on "Next: Recipients". After typing, or after a test send, "Back" and then "Next: Content" show the old text again, without a warning. Someone can approve a test email and then save the old text. "Back" lost untested text before too, but the test send used to save it.

It loses work, but sends nothing by itself and touches no other customer's data, so it doesn't block. **Fix:** pass the text along on "Back", as "Next" does.

### In a headless browser
The real pages, wizard and server actions in a production build of Next 16.1.0, against a stub API that recorded each request:

| Case | Result |
|---|---|
| New campaign: all steps, test send, back to steps 2 and 1, send | works; one send, only after "Send campaign" |
| Draft, scheduled, paused: saved unchanged | every value as before; PATCH only, no send, schedule or resume |
| The same three: edited, test send, back from step 3 to 1 and forward | nothing saved before the last step, then one PATCH with all changes |
| Two clicks on Save in the same instant | two identical PATCH requests, harmless |
| Default choice | "Save without sending" or "Save and keep the date"; a paused campaign has no choice |
| Campaign starts while the page is open | the API's explanation is shown, the page stays |
| Page of a campaign that is sending | goes to the campaign's page |
| Own list missing from the page of lists; a deleted list | the first is shown and kept, the second left out |
| Empty reply-to, preview and plain text | stay empty |
| Test send with an empty body | refused in the page, no request |
| Cold email and outreach step: text unchanged, changed, sequence running | plain-text version cleared only when the text changed; no Edit button while running |

### Locks, test send and tests
- **Locks:** the campaign and both step routes refuse a start between the check and the write. A campaign's lists change only if its own row did, in the same transaction.
- **Test send:** still only to confirmed users of the organisation, after the suppression, account, spend and quota checks. It changes no campaign.
- **Tests fail** when any of these is undone: the status in each of the three writes, the lists' dependence on it, the organisation in both step queries or in the list check, field names only and the number of lists in the campaign's audit row, the page's text in the test send, and the confirmed-user rule.
- Removing only the campaign's first status check fails no test. That is fine: the write still refuses, and removing both fails three tests.
- The whole notification-service suite passes (2,635 tests), and its type check is clean.

### Not checked in the recheck
- The transaction against a real database, and the pages together with the real API, gateway and login.
- Loading a template in the wizard, and how mail programs show the emails.

### Summary for the human
Editing a saved campaign now works, saves everything at once at the end, and never sends or schedules by itself. It can be merged from a security point of view. Better fix the "Back" button first: it is a small change, and today it can lose text without a word. Still to decide before campaigns are switched on: whether a partly sent campaign may be given other lists.

## After the recheck (main session)
"Back" in step 2 keeps the text that was typed. Not tried in a browser again.

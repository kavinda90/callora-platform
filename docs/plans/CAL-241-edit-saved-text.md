# CAL-241: change the text of a saved step or campaign

**Problem.** The step editors could only add and delete, a cold step that has sent can't be deleted, and a campaign's Edit button opened an empty new campaign.

## What changes
- **Cold email and outreach steps** have an Edit button that opens the same form as adding a step, filled in. The API already allowed this change while a sequence is a draft or paused. A running or finished sequence shows why its steps are locked, and the API's refusal now carries that explanation.
- **Campaigns** have a page `/email-marketing/campaigns/[id]/edit`, the wizard filled with the saved campaign. Its last step offers "Save without sending", or "Save and keep the date" for a scheduled one, and starts on that choice. A paused campaign stays paused. All changes are saved together at the last step, so a scheduled campaign can't go out half edited.
- **The API** checks the status again in the write itself, so a campaign or sequence that starts meanwhile stays as it was (409). A campaign's text and lists change together or not at all. A test send can carry the text on the page, which isn't saved by it.
- **Audit log:** changing a step writes `COLD_STEP_UPDATE` or `OUTREACH_STEP_UPDATE` with the names of the changed fields, never the text. `EMAIL_CAMPAIGN_UPDATE` now does the same, and says how many lists were chosen.

Changes apply to emails and calls that haven't gone out yet; the page says so. Nothing starts sending because of an edit, and every email switch stays as it is. No migration.

## Tests
`services/notification-service/src/__tests__/stepEdit.test.ts`: both kinds of step, campaigns, each status, a start between the check and the write, other customers' data, the explanation, the audit row without the text, an unknown step. The pages are checked by types and lint only; they need a look in a browser before go-live.

## Deploy
`io` and the frontend.

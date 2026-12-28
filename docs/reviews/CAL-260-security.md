# CAL-260 security review: one price list on the website

**Verdict: FAIL** (findings 1 and 2; both are fixed by changing a few words)

Branch `cal-260-one-price-list`, commit 2379d30, reviewed 2026-12-28 against `origin/main`.
Everything is by reading the code; no page was opened. The type check couldn't run, because the frontend's packages aren't installed in this worktree.

The plans match the decisions and no logic changed. It fails because the texts it edits still promise things a customer can't do, while the backlog lists CAL-260 as done with "only features that exist".

## Findings in the changed texts

### 1. Medium: webhooks don't send leads
`frontend/src/app/(marketing)/pricing/page.tsx:29,77`, `frontend/src/components/marketing/{FAQ,Features}.tsx`, `frontend/src/app/page.tsx:55`

A customer can add a webhook and send a test. The only real events the code sends are an email being opened or clicked (`services/notification-service/src/routes/resendWebhook.ts:196`). Nothing sends a
qualified lead, a finished call or a won deal (CAL-178, open). This branch moves the promise "pipe them to your own CRM via webhook" from Pro to every plan and adds webhooks to the plan list.
*Scenario:* a customer buys Starter to get leads into their own CRM, sets up the webhook, the test works, and no lead ever arrives.
*Fix:* remove webhooks from these texts until CAL-178 is built, or build it first.

### 2. Medium: leads can't be exported to CSV
`frontend/src/app/(marketing)/pricing/page.tsx:77`

"Export to CSV any time" isn't true. The leads page has no export. The only CSV download is the recipient list of an email campaign. An admin can download all of the organisation's data as one JSON file
(`services/crm-service/src/routes/privacy.ts:64`).
*Fix:* say "Admins can download all data as a JSON file", or build a CSV export.

### 3. Medium: two feature cards in an edited file name things that are off or missing
`frontend/src/components/marketing/Features.tsx:16,26`

- "Transcript-grounded objection handling": the search in past calls is switched off (`services/calling-service/src/lib/transcriptSearch.ts:8`). The same promise is in the homepage FAQ ("using your past
  winning conversations"), its copy in `app/page.tsx`, and `HowItWorks.tsx:19`. D-029 removes the knowledge base from the site.
- "Sends follow-ups" during a call: the assistant has no such tool (`services/calling-service/src/services/callTools.ts`).

*Fix:* remove both.

### 4. Medium: the sign-up page still promises "Bidirectional CRM sync"
`frontend/src/app/(auth)/register/page.tsx:97`

The branch removes this from the homepage, because Callora launches without GoHighLevel (D-026). Both pages' trial buttons lead to this one.
*Fix:* remove it there too.

### 5. Low: the two pages still differ outside the plan list
- **Usage charges:** the homepage FAQ says calls and qualified leads are also billed by use. The pricing page doesn't mention it.
- **Enterprise:** "Unlimited calls (PAYG)" on one, "Unlimited calls and leads" on the other; "custom voice assistants" only on the homepage, "custom integrations" only on the pricing page.
- **"Talk to sales"** on the homepage's Enterprise plan opens `/contact`, which doesn't exist (`Pricing.tsx:47`). The site also shows three different contact addresses on two domains: check that each is
  Callora's and is read, above all the one for privacy requests.
- **Trial:** neither plan list gives its limits, 25 calls and 50 leads (D-028).

### 6. Info: what depends on other open items
- **"1 user"** matches D-029, but the plans are created with 3 and 10 seats (`services/platform-service/src/seed/plans.ts:15`). No customer sees that today. Settle it with CAL-259.
- **"Your account pauses"** after the trial is decided (D-029) but not built (CAL-076).
- **Calls:** campaign calls are refused until consent can be recorded (CAL-095), and customers get no phone number yet (CAL-228). The plans' main feature needs both before sign-up opens.

## Features named in the changed texts

| Feature | At launch |
|---|---|
| Lead discovery, AI scoring | Exists, reachable from Campaigns and Leads |
| Call transcripts | Exists, shown with the lead's calls; needs real calls (finding 6) |
| Prompt testing | Exists, under Call Tools |
| Google and Outlook calendars | Exists, under Call Tools; needs Callora's Google and Microsoft app keys to be set |
| CSV upload of leads | Exists, when making a campaign |
| Webhooks | Only email events (finding 1) |
| CSV export of leads | Doesn't exist (finding 2) |

## Other public claims that the code contradicts (not part of this change)

| # | Severity | Where | Claim | What the code does |
|---|---|---|---|---|
| A | High, before go-live | Privacy policy §9 | Numbers are checked against Canada's do-not-call list | No national register is connected. Callora's own list and the customer's are checked |
| B | High, before go-live | `Compliance.tsx:9`, homepage FAQ | "Consent logging built in" | No screen or route records consent; only a demo call assumes it (CAL-095) |
| C | Medium | `Compliance.tsx:7` | "AWS Secrets Manager" | Not implemented. Vendor keys are encrypted in Callora's own database (CAL-262) |
| D | Medium | `Compliance.tsx:7` | "AES-256 backups" | Backups are encrypted only if a passphrase is set (CAL-262) |
| E | Medium | Privacy policy §3 | Third-party keys are encrypted; the database is managed and encrypted at rest | Callora's vendor keys are encrypted, customers' calendar and GoHighLevel tokens aren't (CAL-083). The production files run their own database container, and nothing there sets up encryption |
| F | Medium | Privacy policy §4 | The list of third parties | Google Calendar and Microsoft are missing. "Your API key is transmitted" is wrong: customers have no Gemini key. It says recordings come back to Callora; the code doesn't store any |
| G | Medium | `Hero.tsx:22` | "14,238 calls placed today" | A fixed number in the code. Callora isn't live |
| H | Medium | Homepage FAQ | Numbers are scanned daily and set aside | The scan isn't scheduled in production, and it uses answer rates, not carrier feeds (CAL-212, CAL-262) |
| I | Low | Homepage FAQ | "Area-code-matched local presence" | The code can choose such a number, but customers can't get numbers yet |
| J | Low | `Footer.tsx:97` | "All systems operational" | Fixed text; it doesn't read the status page |

CAL-262 covers C, D and H. A, E, F, G and J need an item of their own; A, B, E and F also belong with the lawyer's review of the privacy policy.
"Tenant isolation enforced at every query" wasn't checked again here; CAL-002 and CAL-249 cover it.

## The other questions

- **D-028 and D-029:** prices, calls and leads are the same on both pages and match D-028. Slack, SSO, number pool, several users, cold email and SOC2 are gone from both. The knowledge base is gone by
  name (finding 3). Pro is described as more calls and leads.
- **Logic:** none changed. Only texts, prices and one icon with its import. No off-limits file is touched.
- **Docs:** the decision and backlog lines hold no secrets, addresses, customer data or attack details. They name weak website claims and the $10 trial limit, which is acceptable in a public repository.

## Summary

The price list is right and is now the same on both pages, and the change can't break anything. Before merging, take out the promises that leads go out by webhook and can be exported to CSV, because a
customer could buy a plan for them; findings 3 and 4 are the same kind of fix and fit in the same change. Separately, and more important than this branch, the public pages make legal and security promises
that the code doesn't keep, above all the check against Canada's do-not-call list and the recording of consent. Those must be true or gone before anyone can sign up.

## After the review (main session)

Not rechecked by the reviewer yet.
- **1-4:** the texts are gone, also on the sign-up page.
- **5:** Enterprise texts, the broken link and the trial's limits are fixed. Usage charges and the contact addresses: CAL-263.
- **6:** CAL-259, 076, 095 and 228.
- **Other claims:** CAL-262 and CAL-263.

## Recheck

**Verdict: PASS WITH NOTES** (commit c712e90, 2026-12-28, by reading only: the changed texts and the rows CAL-262 and CAL-263)

Findings 1 to 4 are fixed. No text on the homepage, pricing page or sign-up page promises webhooks, CSV export, CRM sync, answers from past calls or follow-ups sent during a call. Of finding 5, the Enterprise
plan, the dead link and the trial limits are fixed; the rest is in CAL-263.

1. **Low, best fixed before merging:** `frontend/src/app/(marketing)/pricing/page.tsx:76` now says "An admin can download **all** your data as a file". The export isn't complete: the app's own page says "It does
   not include everything we hold", and long transcripts are cut off (`frontend/src/app/(dashboard)/settings/data/data-page-client.tsx:142`; the rest is CAL-121). My first review suggested the word "all";
   that was my mistake. *Fix:* "An admin can download your leads, contacts and calls as a file at any time."
2. **Low:** "area-code-matched local presence" in the homepage FAQ (claim I above) is in neither CAL-262 nor CAL-263. *Fix:* add it to CAL-262.
3. **Info:** the Enterprise plan has a "success engineer" on the homepage and a "success manager" on the pricing page. Use one name.

- **Features:** the others that the changed texts name exist: enrichment, best time to call, prompt testing, booking, price lookup, handover to a person, both calendars, CSV upload and the CRM. What they need
  before launch is in finding 6 above.
- **Both pages:** prices, calls, leads and users agree with each other and with D-028 and D-029.
- **Public repository:** the two rows describe wrong website claims in general terms. They hold no secrets, addresses, customer data or attack details. CAL-263 does say publicly that the privacy policy doesn't
  match the product; that is acceptable before launch, and one more reason to correct it before sign-up opens.

**After the recheck:** its three notes are fixed as suggested.

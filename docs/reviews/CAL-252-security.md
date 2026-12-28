# CAL-252 security review: commands that create the plans and the first admin

**Verdict: PASS WITH NOTES**

Branch `cal-252-seeds`, commits 4faf9a5, 9278dd5 and 8a91b86, reviewed 2026-12-28 against `origin/main`.
*Run* = tried here, without a database. *Read* = by reading only. No image was built and Stripe was not called.
Prices and limits wait for the human and are not judged. Nothing here holds the merge; findings 1 and 2 matter before sign-up is opened.

## Findings

### 1. Medium, older: with these plans, only the spend cap limits searches, AI and email, and it is higher than the settings suggest
`services/platform-service/src/seed/plans.ts:14-18`, `services/billing-service/src/spendCap.ts:33-38`, `services/campaign-service/src/workers/trialExpiryWorker.ts:140` (*Read*)

The seed leaves the monthly limits for Places, Gemini tokens, email and API calls empty, which means unlimited. Calls and leads do have limits. What is left for the platform's costs:

- the spend cap of each organisation, reserved before every search, AI request, call and bulk or cold email. A check that fails refuses the work;
- for calls, also the trial's own call limit;
- for lead searches, also the plan's lead quota, but results that add no new lead don't use it up.

The production compose files don't pass on the default caps, so $100 a day and $1,000 a month apply to every new organisation, not the lower values in `.env.production.example` (known: CAL-199).
Free trials also never end (known: CAL-076), so a free account keeps that allowance every month. Until now nobody could sign up on a new database; these commands make both gaps count.

*Fix:* not in this branch. Before sign-up is opened, do CAL-076 and the spend-cap part of CAL-199, and let the human decide on limits for Places, Gemini and email together with the prices.
The admin route for plans can't set those limits (`routes/plans.ts:20-28`), so the seed is the easiest place for them.

### 2. Low: a new password doesn't end sessions that are already open
`services/platform-service/src/seed/admin.ts:33-34`, `services/platform-service/src/middleware/platformAuth.ts:48-59` (*Read*)

An admin session lasts up to 12 hours, and is checked only for its signature and that the admin still exists. After `--reset-password`, a session opened with the old password goes on until it runs out.
For a lost password that is harmless. For a stolen one, the operator would think that access has ended when it hasn't.

*Fix:* say in `docs/ops/CLIENT_ONBOARDING_CHECKLIST.md`: if the password may be stolen, also change `PLATFORM_JWT_SECRET` and recreate `edge`, which signs every admin out.
Later, a backlog item to end the sessions of platform admins on a reset, as is done for customers.

### 3. Low: other docs still ask for the admin password in a settings file
`.env.production.example:117-120`, `docs/setup/PLATFORM_SETUP.md:30-33` and `:78`, `docs/CLIENT_ONBOARDING_CHECKLIST.md:34` (*Read*)

They name `PLATFORM_ADMIN_EMAIL`, `PLATFORM_ADMIN_PASSWORD` and `PLATFORM_ADMIN_NAME`, and the example says `seed:admin` uses them. No code reads them.
Someone who follows this stores a password in plain text for nothing, perhaps one they use elsewhere, and then can't sign in with it.

*Fix:* remove the three settings from these files, and correct the sign-in line in the setup guide.

### 4. Low: a mix-up of the two Stripe prices isn't noticed, and the docs point to a page that can't correct it
`services/platform-service/src/seed/plans.ts:32-36`, `docs/ops/CLIENT_ONBOARDING_CHECKLIST.md:37`, `frontend/src/app/admin/plans/page.tsx:37` (*Read*)

The command checks only that a price starts with `price_`. With the two swapped, a customer who chooses Starter is sent to a payment page with Pro's price, and gets Pro. The payment page shows the real amount
before they pay, but revenue figures use the amount in our own table. The same price for both plans is refused by the database, and nothing is created.
The checklist and the comment in `plans.ts` say to change a plan on the admin page **Plans**, but that page only shows them. Changing one needs the admin API.

*Fix:* add to the checklist: compare each price ID with Stripe after the command, and open one payment page per plan before launch. Correct the sentence about the admin page.

### 5. Info: "Nothing was changed" can be wrong if the connection drops at the last moment
`services/platform-service/src/seed/run.ts:14` (*Read*)

If the database saves the change but its answer is lost, the command says that nothing was changed. The admin then exists with a password nobody has seen. Running it again shows this, and `--reset-password` solves it.
*Fix:* none needed.

## What was checked and is fine

- **Password:** 144 random bits from Node's `crypto`, stored only as a bcrypt hash (cost 12), printed once after the transaction is saved. It is never an argument, so it isn't in the shell history or process list.
  Output of `docker exec` goes to the operator's terminal, not to the container's log. The audit row holds the admin's ID, no address, password or hash (*Read*, and the branch's tests).
- **Errors:** the first commit printed Prisma's own message, which can name the database host and user. 9278dd5 fixes that: only the commands' own texts are shown, otherwise the error's name and code.
  *Run* with an unreachable and an unreadable database address: neither address, user nor password appeared, and the exit code was 1.
- **Audit:** the row is in the same transaction as the change. If it can't be saved, nothing is. The rows belong to no organisation, so no customer sees them. Price IDs in them are not secret.
- **Running by accident:** both files start only when they are the program itself. *Run:* importing both did nothing. The bundles are compiled file by file, not merged into one, so this holds in `edge` and
  in `core`, which also contains platform-service's files.
- **HTTP:** no route, worker or bundle imports the files; only the tests do. No route creates a platform admin.
- **`no-price-free`:** it never reaches Stripe. Checkout and plan change accept only Starter, Pro and Enterprise, and plan change reads only those plans. Stripe's prices start with `price_`, so no subscription can match it, neither
  when a purchase is stored nor in the daily plan report. It gives nobody a paid plan. MRR uses our own amounts, 0 for Free.
- **No Enterprise plan:** checkout answers "Plan not found", a plan change "unavailable", and the billing page doesn't offer it. MRR, metrics and the plan report list only what exists. The admin page's plan list is read from the table.
- **Running twice:** existing plans and admins stay as they are. Two runs at once are stopped by the unique columns, and the second changes nothing.
- **Production image:** `bundles/edge/Dockerfile` copies platform-service's `dist` and `package.json`, the shared package and the database client, and the commands need no module that `edge` doesn't already use. The path in the checklist
  fits its working directory, and the container has `DATABASE_URL`. `npm run seed:*` fits the development image (*Read*).
- **Docs:** only placeholders for prices and addresses in the added lines; no secret, server address or personal data.
- **Not touched:** tenant data, webhooks, compliance checks, migrations and the other files of CLAUDE.md section 7.
- **Tests:** all 126 of platform-service pass (*Run*). `tests/crash-guard.test.ts` could not start here, because the generated database client is missing from this worktree's `shared/dist`. The branch adds one name to its list of
  functions that await their callback, which is correct (*Read*). CI must show it green.

## Summary for the human

The two commands are safe to merge. The password is strong, shown once and stored only as a hash, errors don't reveal the database's details, and nothing on the web can start the commands. The made-up price of the free plan can't
lead to a charge or a free paid plan. Before you open sign-up, two known gaps need closing, because these commands make sign-up possible: free trials never end, and each new account may use up to $100 a day and $1,000 a month of
our vendors' services. Please also decide on monthly limits for searches, AI and email when you decide on the prices. The rest are corrections to the docs.

## After the review (main session)

Not rechecked by the reviewer.
- **1:** CAL-261, together with CAL-076; the human decides on the limits.
- **2, 4, 5:** in the checklist and the comment.
- **3:** removed from both guides. The lines in `.env.production.example` are left to the human.
- Both commands were run on an empty Postgres with all migrations, and `tests/crash-guard.test.ts` passes.

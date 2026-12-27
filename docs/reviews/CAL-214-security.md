# CAL-214 security review: emails above 100 KB

Branch `cal-214-email-size`, commit f73c723 against origin/main. Reviewer: security-reviewer, 2026-12-26.
No separate plan: the backlog row and the commit describe it.

**Verdict:** PASS WITH NOTES. Fix findings 1 to 3 before merging; they are small. The rest can follow.

*Run* means I ran it on loopback: the real edge, old and new, in front of the real io app, with the tests' fake database. *Read* means
by reading only.

The new order itself is sound. But 100 KB at the edge was also the only limit for some things behind it, and those now get up to 5 MB.

## Before merging

### 1. Medium: whole emails go into the audit log and into every list
`services/notification-service/src/routes/emailMarketing.ts:232` and `:1078` (audit), `:155` and `:1057` (lists);
`services/auth-service/src/routes/auditLog.ts:39-63`.
Each change of a template or campaign stores the complete HTML and plain text in `AuditLog`. The audit page reads 50 such rows, the
API up to 200. The campaign list returns up to 200 campaigns with their texts, and the overview page asks for 200. The template list
has no limit.

*Run (a model of the rows, no database):*

| Rows | 50,000 characters per text | 500,000 per text |
|---|---|---|
| 51 | 5 MB answer | 51 MB answer, 265 MB of memory |
| 201 | 20 MB answer | 201 MB answer, 925 MB of memory |

The containers have 512 MB, the frontend 256 MB. So one customer with many large emails can stop edge, io or the frontend for
everybody, without meaning to.

*Fix:* log only the names of the changed fields for `htmlBody` and `textBody`. Leave both out of the campaign list (`select`/`omit`),
which doesn't show them. The template pages use them, so give that list a limit now, and load the text on opening later.

### 2. Medium: adding list members has no limit of its own
`services/notification-service/src/routes/emailMarketing.ts:776-778`, loop at `:832`. *Run:* one request with 200,000 addresses was
refused by the old edge (413). Now it is accepted and makes 400,005 database calls, one after another; they go on if the client has left.
The CSV import has a limit of 10,000 rows.

*Fix:* `.max(10_000)` (`MAX_CSV_ROWS`) on `emails` and `contactIds`. The same for `listIds` (`:87`), with a small number.

### 3. Medium: the full path isn't restored for every request
`bundles/edge/src/index.ts:280-285`. The path is put back in a late proxy hook, which the proxy library doesn't run for every request.
io then sees a path without its prefix. *Run:* a signed-in user reached a route of io that isn't meant for customers. Main has
this on all proxied routes. New here: a JSON body now arrives with it, where it used to hang. io's `/internal` routes refused it, because production
requires the internal token, so I found no way to send or change anything.

*Fix:* set the path with the option `pathRewrite: (_path, req) => req.originalUrl` in `tenantProxy` instead of in the hook. *Run:*
this closes it, for core too. Add a test. The details are with the main session.

## Later

### 4. Low: the gateway drops the prefix, and its test doesn't notice
`services/api-gateway/src/index.ts:211`. *Run:* `/api/email-marketing/templates` arrives as `/templates`, which notification-service
doesn't have. Main has this on all its tenant routes. Production uses edge, so nothing is exposed; but the change has no effect in
the gateway. *Fix:* the same `pathRewrite`, and check the address in `tests/email-size-route.test.ts` for both entries.

## Answers

1. **Order.** Request id, metrics, helmet, CORS and the address limit still come first, then the API limit and the login. *Run:* the
   response headers are the same for both of our origins, and a foreign origin gets 403. Blocked organisations were never
   refused at edge, but in notification-service, as before. No other route changed. Case, double and encoded slashes and dot segments
   gave the same answers in old and new.
2. **Streaming.** *Run:*
   - Without a login: 401, and io sees nothing. That is better than before, when edge parsed first.
   - 6 MB, with and without a length: 413 from io, five of five. A cut connection is cut towards io too.
   - A request with two contradictory lengths: 400 at edge. A body that the proxy mislabels can't become a second request: io refuses
     it, and each connection to io serves one request.
   - *Read:* Caddy ends a body after 60 seconds. io parses up to 5 MB before it checks the session, but edge has checked the
     signature by then, and a user has 120 requests a minute.
3. **Trust.** `router.use(authenticate)` stands before every `/api/email-marketing` route. It checks the JWT, the token's version and the
   organisation's status against the database, and takes the organisation from there, not from edge's headers.
4. **Other bodies.** *Run:* the CSV import and plain text behave as before. Edge already passed them on unparsed, so the import's own
   limits (10 MB, 10,000 rows) were in force before too.
5. **Server actions.** `experimental.serverActions.bodySizeLimit` is the right place for Next 16.1.0 (*read* in its source). It applies to every
   action, also sign-in. Unknown actions are refused before the body is read. 4 MB instead of 1 without a login is acceptable, and
   Next has no setting per action. The largest email in the test is 2 MB.
6. **Timeout and texts.** 35 seconds is for one action only, and below Caddy's 120. The new texts contain nothing internal and no longer repeat
   what was sent. The automations page now says when loading failed, instead of showing an empty list.

## What I ran

notification-service tests 2087 of 2087, six root test files on edge and gateway 436 of 436, and two temporary probe files, now removed.
Not run: a real database, a browser, a Next build, Caddy.

## Summary

Large emails now get through, only with a login, and no check is lost on the way. But the old 100 KB limit also protected things nobody
had limited: the audit log and the lists now carry whole emails, and one request can add hundreds of thousands of addresses. Both can
make the service slow or stop it for everybody, and both fixes are a few lines. The third finding is older than this change and is
held back by the internal token; it should be closed now because the change lets more through.

## After the review (main session)
- **1 fixed:** the campaign and template lists leave the texts out, and a template's texts are read when it is opened (`GET /templates/:id`, new). The
  audit rows say that a text or an automation's steps changed, not the text. An automation's steps may have 100,000 characters together, not 200,000.
- **2 fixed as proposed,** and a campaign takes at most 100 lists.
- **3 fixed as proposed,** checked again with the reviewer's request. `core` now asks for the internal token on every `/internal` route, as `io` does.
- **4 fixed:** the gateway passes the whole path on, and the test checks it for both.

## Re-review

Commit dc6cb9b against f73c723. Same reviewer, 2026-12-26.

**Verdict:** PASS WITH NOTES. Findings 1 to 4 are fixed. One small new point is worth fixing with the merge; nothing blocks it.

### New

**R1. Low: a template still loading can be lost, and the old text goes out.** `frontend/src/app/(dashboard)/email-marketing/campaigns/new/wizard.tsx:385-397`,
buttons at `:463` and `:518`. *Read:* only the template menu waits. Someone who picks a template and continues at once saves the text from
before. Then the page says "Loaded", but the saved campaign, which is what is sent, still has the old text, perhaps the sample.
Before this commit the template was there at once. Campaigns are still switched off.
*Fix:* also disable the continue and test buttons while `loadingTemplate` is true.

### What was asked

1. **Whole texts elsewhere.** None left that carries emails. *Read:* every query on campaigns, templates and automations, every audit row of these routes,
   and the audit lists for customers and operators. Single campaigns and the answers to a change still carry one email's text, which is fine.
   The sweeps select ids only. The automations list still holds all steps and has no limit on the number of automations, but not more
   than on main.
2. **The token in core.** All four callers send it (*read*): qualification, scraping, and the two pushes to GoHighLevel. The compact and tiny
   files give edge, core and io the same variable and don't start without it. During a deploy with a new token, requests between an old and a
   new container are refused for a moment, as io did already. The development setup has no token and is unchanged. The check matches
   paths as the routes behind it do (*run*, also in capitals).
3. **The path change.** *Run,* old and new edge with 17 addresses: query strings are passed on unchanged, among them OAuth callbacks, unsubscribe and tracking
   links with encoded characters. The only differences are in unusual paths: a double slash inside becomes one, a backslash becomes a
   slash, and a full URL becomes its path. The part that decides about login and limits stays the same. JSON bodies still arrive, metrics keep their
   labels, the in-process apps answer as before, and finding 3 can't be repeated. The webhooks have their own proxies and didn't change.
4. **The new route.** It asks for the id together with the token's organisation and leaves out deleted templates. Another organisation gets 404 (*run*, in the
   new test).
5. **Automations above 100,000 characters.** Edge's old limit was 102,400 bytes for the whole request, so hardly any can exist. One that does
   keeps running and can be switched on, off and renamed; only new steps must be shorter (*read*).

### What I ran

notification-service tests 2091 of 2091, root tests 1500 of 1500, typechecks of notification-service, api-gateway, edge and core, and one temporary probe
file, now removed. Not run: a real database, a browser, the frontend's typecheck (its packages aren't installed in this worktree).

### Summary

The lists and the audit log no longer carry whole emails, one request can add at most 10,000 people, and the full path now reaches the services for
every request. Core is protected by the internal token like io. What is left is a small gap in the campaign page: continuing while a
template is loading keeps the old text.

### After the re-review (main session)
**R1 fixed as proposed.**

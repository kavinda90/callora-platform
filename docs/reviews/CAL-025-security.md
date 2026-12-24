# CAL-025 — security review

Branch `cal-025-track-secret` vs `origin/main` (commits 15ad6ce..903378c). Reviewer: security-reviewer · 2026-12-24
Plan: `docs/plans/CAL-025-track-secret.md`. Origin: `docs/reviews/CAL-032-security.md` finding 2.

**Verdict:** PASS WITH NOTES

Nothing blocks this merge. The compose change is correct in all three files. N1 (a wrong command in the checklist) is worth fixing on
this branch. N2 needs a manual check by the human before the next deploy.

## Verified independently
- **Compose checks.** I reran criteria 1-3 with `docker compose --env-file /dev/null -f <file> config` and dummy values, and started no
  containers. All six runs exit 0, and none prints a warning naming the variable.

  | File | Only service with the variable | Set | Unset |
  |---|---|---|---|
  | `docker-compose.compact.yml` | `io` | `dummy-track` | `""` |
  | `docker-compose.tiny.yml` | `io` | `dummy-track` | `""` |
  | `docker-compose.yml` | `notification-service` | `dummy-track` | `""` |

  The production pair (`compact` + `docker-compose.prod.yml`) also renders it once. The override does not touch `io`.
- **Every consumer is covered.** `trackSecret()` is the only reader of the variable in production code (`coldEmailRender.ts:29-33`). Its
  callers are the tracking hash (`:46-67`) and the reply token (`lib/replyToken.ts:34-40`). Notification code is packaged only in the
  `io` bundle (`bundles/io/src/index.ts:35,105`) and in its own dev container. No other container needs the key.
- **No second verifier with another key.** Tracking hashes are verified only in `routes/coldEmailTracking.ts:40,70`. Reply tokens are
  verified only through `parseReplyToken` (`routes/coldEmailInbound.ts:184`, `replyToken.ts:84`). The gateway and edge only proxy these
  paths. The workers that sign run in the same container as the routes that verify, so both sides switch together.
- **Empty value.** `||` at `coldEmailRender.ts:30` treats `""` as unset, so it falls back to `NEXTAUTH_SECRET`. With both empty it throws.
  An empty HMAC key is not reachable. A whitespace-only value would be accepted as a key (covered by the guard in N2).
- **Unsubscribe is unaffected.** Tokens are signed with `NEXTAUTH_SECRET` (`coldEmailRender.ts:40-44,69-87`) and verified with it
  (`routes/emailCompliance.ts:28`). `coldEmailSecrets.test.ts:81` covers exactly the case where the tracking key is set and different.
- **Scope.** Three compose files, one ops doc, the plan and the backlog. No application code, `.env*`, workflow, `Caddyfile` or migration
  change. No real secret in the diff. Production compose needs human approval (plan header), which the human's merge gives.
- **Not run:** the test suite. No code changed and the worktree has no installed dependencies. No `.env*` file was read, so
  statements about the template rely on the plan.

## Findings
None at critical, high or medium.

**N1 — Low (operational, pre-existing line that now matters): "restart" does not load the new key.**
`docs/ops/CLIENT_ONBOARDING_CHECKLIST.md:90` (step 7) says "Restart the io bundle", and `:32` gives the command as
`docker compose … restart io`. `restart` reuses the existing container with its old environment, so changed `.env` values are not applied.
- *Failure scenario:* the operator sets the key, runs `restart io` and believes it is active. Emails go out signed with `NEXTAUTH_SECRET`.
  The next deploy runs `up -d`, recreates `io` and switches keys. Click links in sent mail then return 404. If
  `COLD_EMAIL_REPLY_DOMAIN` was already live, outstanding reply tokens stop verifying and `stopOnReply` does not fire for them. That is
  the failure CAL-025 is meant to prevent.
- *Fix (docs only):* in step 7, and after the key block at `:76`, use
  `sudo docker compose -f docker-compose.compact.yml -f docker-compose.prod.yml up -d io`, and say that `restart` does not reload `.env`.
  Correct `:32` too, since the Stripe keys have the same problem. In the note at `:95`, say "setting or changing it later", because
  setting it for the first time also switches keys.

**N2 — Low (conditional on an operator mistake; new with this PR): a template placeholder becomes a public signing key.**
`docker-compose.compact.yml:178`, `docker-compose.tiny.yml:133`. The value used to be ignored, and now it is used.
- *Likelihood: realistic.* `docs/ops/DEPLOY_PROD.md:108` tells the operator to copy the template to the live `.env`. Its list of secrets
  to generate (`:113-122`) omits `COLD_EMAIL_TRACK_SECRET`, and `:125-127` calls Resend optional. The new checklist warning sits in a
  different document. Nothing at startup would notice.
- *Impact: limited.* The key signs no login, session or unsubscribe token, and exposes no tenant data. With it, an attacker can:
  - Build `/api/cold-email/track/click/<anything>/<hash>?u=<phishing URL>` on our domain. The redirect happens even if the send does not
    exist (`coldEmailTracking.ts:76-111`). This adds little, because the hash covers only the send ID, so any recipient of a real tracked
    link can already swap `u` (N3).
  - Forge opens, clicks and replies for a send whose ID they know. A forged click (with `stopOnClick`) or reply (with `stopOnReply`)
    stops that recipient's sequence, and a forged reply stores attacker text in that tenant's inbox. IDs are cuids that appear only in that
    recipient's own email, so mass abuse is impractical. It can only stop outreach, never restart it.
- *Before deploy (human):* confirm the VPS value is a generated one, or empty. Empty is safe. Do not paste the value anywhere.
- *Fix:* add `COLD_EMAIL_TRACK_SECRET` to the generate list in `DEPLOY_PROD.md`. Blank the value in the template (human, §7 file), so a
  copied template falls back safely.
- **Startup guard: yes, file a backlog item, Low priority, not a blocker for this PR.** The current checks test only that
  `NEXTAUTH_SECRET` is present (`bundles/io/src/index.ts:73`, `notification-service/src/index.ts:13`), and those for
  `PLATFORM_JWT_SECRET` do the same (`bundles/edge/src/index.ts:338`). Write one shared check that refuses to start in production when a
  signing secret is under 32 characters after trimming or matches a known template placeholder. An unset tracking key must stay allowed.
  Cover the two JWT secrets as well. That is where most of the value is, because a guessable one lets anyone forge logins.

**N3 — Low (pre-existing, not from this PR): the click redirect does not authenticate its target.**
`coldEmailRender.ts:46-52,102` signs only `sendId`, and `coldEmailTracking.ts:67-111` redirects to any http(s) `u`.
- *Exploit:* anyone who receives one tracked cold email replaces `u` with a phishing page and gets a working link on the Callora domain,
  whatever key is in use. This can also damage the domain's reputation.
- *Fix:* include the target URL in the click HMAC. This invalidates earlier links, so do it before the first real send. Backlog item.

**N4 — Low while tiny is unused (pre-existing): tiny builds email links to localhost.**
`docker-compose.tiny.yml:122-133` passes neither `APP_URL` nor `PUBLIC_GATEWAY_URL`, so `coldEmailRender.ts:23-26` falls back to
`http://localhost:4000` for tracking **and unsubscribe** links. It also omits `COLD_EMAIL_REPLY_DOMAIN`, so replies are never attributed.
- *Failure scenario:* cold email sent from a tiny deploy carries a dead unsubscribe link, which breaches CASL and CAN-SPAM.
- *Fix:* pass `APP_URL` and `COLD_EMAIL_REPLY_DOMAIN` as compact does, before tiny sends any cold email. Production uses compact, which
  sets both (`docker-compose.compact.yml:174,176`). Backlog item.

## Summary for the human
CAL-025 is safe to merge. The tracking key now reaches exactly the containers that run notification code and no others. Leaving it empty
safely falls back to the login secret, and unsubscribe links do not depend on it. Before the next deploy, check that the value on the VPS
is one you generated, or is empty: a placeholder copied from the template would now be used, and it is public in the repo. The damage
would be limited to forged tracking and reply events, not logins or tenant data. Apply the key with `docker compose … up -d io`, not
`restart`, which keeps the old environment. I recommend fixing that wording on this branch (N1), and filing three Low backlog items: a
startup guard for weak or placeholder signing secrets, signing the click target, and the missing email URLs in the tiny compose file.

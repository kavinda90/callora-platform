# CAL-244 security review: what a deploy prints in public

Commit 0405abd (`cal-244-deploy-file`), `.github/workflows/deploy.yml`, against `origin/main`. Reviewer: security-reviewer, 2026-12-27.
The file is off limits without the human's word (CLAUDE.md, section 7). Kavinda approved this change in `docs/decisions.md` D-024 (1).

**Verdict:** PASS WITH NOTES. It is better than today's file on every path I tried, so it can be merged. Finding 1 has to be closed before the first deploy: part of a
setting can still reach the public log.

*Run* means the script with stand-ins for `ssh`, `git` and `docker`, or the real Docker Compose with made-up settings. No server was contacted.

## Findings

### 1. Medium, before the first deploy: a setting that contains `$` is partly printed
`deploy.yml:193` (`up`) and `:223` (`ps`). *Run with Docker Compose 2.33.1.* Compose takes `$` and the letters after it for the name of another setting. It warns that this one "is not set",
and the name in the warning is a piece of the value. That is no error: the check on line 159 passes and drops the warning, and then `up` and `ps` print it again, in the public log.
The old file had the same leak. A stand-in that warns during `up` confirmed that the text gets through.
*Fix:* send the error output of both commands to a file on the server, as is done for the migration, and print only our own line if `up` fails. Better still, also stop at the check,
without showing the text, when Compose warns about a name that isn't in our compose files: the app would get a damaged setting anyway.

## Checked, no finding

- **Settings missing or unreadable** (*run*): the job fails before the login, nothing is started, and only the name of the missing setting is shown.
- **Migration fails** (*run*): the job fails, the app isn't updated, and the details are in a file that only the deploy user can read (mode 600). An older file is removed first. A migration that
  succeeds shows nothing of its output either.
- **Registry login** (*run*): dropped after success, after a failed login, pull, migration or `up`, and after a failed health check. If the settings check fails, nobody has logged in yet.
- **Token** (*read*): goes to `docker login` through its input. It is still part of the `ssh` command, as before; GitHub masks it, and it ends with the run.
- **A failure still fails the job** (*run*): login, pull, migration, `up`, restarting, flapping and crashing containers all end with exit 1. Success needs the line "Deploy complete".
- **Nothing else changed** (*read*): the same images, the same order of migration and `up`, the same health check and clean-up. Triggers, permissions and the approval step are untouched.

## Summary for Kavinda

A deploy now shows much less in public, and it still stops when something is wrong. One gap is left: if a password contains a dollar sign, a piece of it could be shown. That is quick to
fix, and has to be done before the first deploy.

## After the review (main session)

Finding 1 is fixed, not looked at again by the reviewer: what `up` and `ps` print as errors stays on the server, and the deploy stops before anything changes when Compose warns about a name that isn't in our compose files. Tried with stand-ins, in ten cases.

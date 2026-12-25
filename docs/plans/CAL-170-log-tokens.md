# CAL-170 — No link tokens in the web server's log

## Criteria
1. Caddy logs the path of a request, its referrer and a redirect's target without the query, in the access log and in the error log.
2. Everything else in the log stays: path, status, duration, address.

## Checked
With `caddy:2-alpine` and the real `Caddyfile` on this computer, upstreams down: four links with made-up tokens, none in either log. Before the change to the default logger, the error log still showed them. `Location` was checked with the site's log block and a redirect.

## At deploy
Logs written before this still hold tokens. Password reset links expire, but unsubscribe and Zapier links may not.

## Log
- 2026-12-25 main session: built, no migration.

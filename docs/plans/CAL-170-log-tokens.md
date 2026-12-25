# CAL-170 — No link tokens in the web server's log

## Criteria
1. Caddy logs the path of a request, its referrer and a redirect's target without the query, in the access log and in the error log.
2. Credentials in headers of our own (`X-API-Key` and two internal ones) are not logged either.
3. Everything else in the log stays: path, status, duration, address.

## Checked
With `caddy:2-alpine` and the real `Caddyfile` on this computer, upstreams down: four links with made-up tokens, none in either log. Before the change to the default logger, the error log still showed them. `Location` was checked with the site's log block and a redirect.

## At deploy
A running Caddy keeps its old settings, because the deploy doesn't recreate an unchanged container. Afterwards run:
`docker compose -f docker-compose.compact.yml -f docker-compose.prod.yml up -d --no-build --force-recreate caddy`
This also removes the container's old log.

Logs written before this still hold tokens. Password reset links expire, but unsubscribe and Zapier links may not.

## Log
- 2026-12-25 main session: built, no migration.

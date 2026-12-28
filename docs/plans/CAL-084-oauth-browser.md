# CAL-084: a connection is finished in the browser that started it

**Problem.** Connecting GoHighLevel or a calendar goes through a link with a signed `state`. It proves which organisation asked,
not that the person who approves is the one who asked. Someone could get another person to approve a link, and that person's
account would then be connected to the wrong organisation.

**Change.**
- `shared/src/oauthConnect.ts` (new, used by crm-service and calling-service, replaces their two copies): `startConnection` makes a
  random key for the browser and puts only its hash in the signed `state`. `finishConnection` asks for both.
- `POST /api/ghl/connect` and `POST /api/call-config/calendar/connect` also return `browserKey`. The server action stores it in a
  cookie and passes only the address on to the page (`frontend/src/lib/connectKey.ts`).
- The cookie: `HttpOnly`, `SameSite=Lax`, `Secure` when the app runs on https, 15 minutes, and only for the path of its callback. The callback removes it from the browser; the
  server keeps no list of used links.
- The `state` names its product, so one for a calendar can't be used for GoHighLevel.

**Conditions.** The website and the callbacks share one host name, as in the Caddyfile. If they didn't, every connection would be refused.
Whoever starts two connections of one kind at once can finish only the last.

**Not changed.** How long a link lasts (GoHighLevel 15 minutes, calendars 10), the vendors' addresses, the stored tokens (CAL-083). No migration, no setting.

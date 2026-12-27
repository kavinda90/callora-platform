# CAL-074: the mail server's settings from the admin page

The SMTP settings were read from the environment once, so a password changed on the admin page had no effect and reading it wasn't logged. They were the last vendor key read that way.

- `services/notification-service/src/lib/mailServer.ts` reads host, port, user, password and sender address with `getServiceSecret` for each email (cached for 60 seconds, logged like the others). Without a value on the admin page, the environment's applies, as before.
- If they can't be read, or the port or sender can't be right, nothing is sent, and the email counts as certainly not sent, never as unknown (D-012). An automation tries it again; for our own emails the caller decides, and a password email has to be asked for again.
- The sender address on the admin page now counts too, before `EMAIL_FROM`.

**What changes in production:** if SMTP settings are saved on the admin page and not in `.env`, all of Callora's own emails start to go out after the deploy: verification, password, payment, welcome, trial reminder, qualified lead, weekly summary, those an operator sends from the admin pages, and campaign test sends to the customer's own confirmed users. Cold email, campaigns and automations keep their own switches, which stay off.

Settings saved on the admin page now win over a working `.env`, one by one. **Before the deploy,** check all five there: save all of them or none, because a new host saved alone is given the login from `.env`. **After it,** send a test email.

`VAPI_WEBHOOK_SECRET` stays in the environment on purpose: `io` checks it before it starts.

Tests: `mailServer.test.ts`; `sendGuard.test.ts` and `tests/blocked-org-guard.test.ts` know the new file. No migration. Deploy: `io`.

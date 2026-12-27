# CAL-074: the mail server's settings from the admin page

The SMTP settings were read from the environment once, so a password changed on the admin page had no effect and reading it wasn't logged. They were the last vendor key read that way.

- `services/notification-service/src/lib/mailServer.ts` reads host, port, user, password and sender address with `getServiceSecret` for each email (cached for 60 seconds, logged like the others). Without a value on the admin page, the environment's applies, as before.
- If they can't be read, nothing is sent, and the email counts as certainly not sent: it is tried again and never marked unknown (D-012).
- The sender address on the admin page now counts too, before `EMAIL_FROM`.

**What changes in production:** if SMTP settings are saved on the admin page and not in `.env`, Callora's own emails (verification, password, payment, welcome) start to go out after the deploy. Cold email, campaigns and automations keep their own switches, which stay off.

`VAPI_WEBHOOK_SECRET` stays in the environment on purpose: `io` checks it before it starts.

Tests: `mailServer.test.ts`; `sendGuard.test.ts` and `tests/blocked-org-guard.test.ts` know the new file. No migration. Deploy: `io`.

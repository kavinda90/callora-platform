# CAL-100, CAL-104, CAL-105, CAL-115 — Four small fixes

- **CAL-100:** when Vapi can't be asked how a demo call ended, the page shows what the webhook saved. The time-out itself is
  stored only while the call is still open. A campaign's name can't start with `__`: those names are the app's own.
- **CAL-104:** `apiUrl()` in the frontend refuses a path that resolves outside `/api` (or `/api/platform`). Every request
  that puts an ID in its path goes through it.
- **CAL-105:** deleted tenant webhooks, email campaigns, lists, templates and automations are no longer listed or opened.
  Sending one was closed before (CAL-169). The deal page's empty "Activity" part is gone: no service has it.
- **CAL-115:** a key saved on the admin page loses the space around it, and is refused with a line break, a space or a
  character that no key has; mail passwords may have spaces. A bad Resend key counts as "not sent", without its text.

No migration, no new setting, no new dependency.

## Log

- 2026-12-26 built by the main session, on CAL-090 (both change `routes/demo.ts`).

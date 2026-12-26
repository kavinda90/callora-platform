# CAL-088, CAL-096 — Vapi's messages reach us, and a spoken opt-out counts

**Before:** `edge` and the gateway asked Vapi for a customer's login, so no result, tool call or opt-out ever arrived.
Vapi's documentation (read 2026-12-26) also differs from what our code read:

| Ours | Vapi's documentation |
|---|---|
| no `serverMessages` | transcripts aren't in the default list |
| `POST api.vapi.ai/call/<id>/control` with our key | `call.monitor.controlUrl`, a different host for each call, no key |
| `toolCalls`; a single answer without an id | `toolCallList`; `results` with `toolCallId`, the result as text |
| `durationSeconds` | `startedAt` and `endedAt` only |
| report up to 100 kB | the report holds the conversation several times |

**Now**
- `POST /api/vapi/webhook`, and no other path, passes to calling-service with its bytes unchanged, before the JSON parser
  and the login check. 6,000 requests a minute per address.
- We ask for final transcripts, tool calls, status updates and the report.
- A call is ended at its own address, which must be `https` at `*.vapi.ai`. If the event has none, Vapi is asked for it.
- **The final report is searched for an opt-out before anything else**, whatever the call's status, also for demo calls,
  unknown calls and closed organisations. If it can't be saved, the answer is 500 and nothing else happens.
- The person's own clear words block the number for every customer and end the call. A summary, a voicemail call, a recorded
  menu or an unclear sentence blocks it only for the customer who called.
- A stranger can't fill the memory of `io`: see `lib/webhookBody.ts`.
- The booking tool accepts only an open slot and books once for each call.
- A call summary stays on the call and no longer replaces the customer's notes (part of CAL-177).

**What starts in production** once the webhook is set up in Vapi's dashboard (`docs/ops/DEPLOY_PROD.md`): call results,
summaries and scores (Gemini, within the limits), calling again people who didn't answer (D-016 item 3), and the tools the
assistant may use during a call. Its booking tool would have made Google or Outlook email an invitation to the person: held
back, because nobody has approved that email (CAL-202).

**Not checked:** a real call. The other inbound webhooks (GHL, Resend, cold email) stay as they are, see CAL-030.

## Log

- 2026-12-26: built.
- After the review (FAIL): all findings fixed or filed, see its last section.

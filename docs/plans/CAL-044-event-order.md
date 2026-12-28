# CAL-044: email events in the wrong order

Resend's events arrive in any order. A late "delivered" could overwrite a bounce or a complaint.

**The rule** (`notification-service/src/lib/emailStatus.ts`): a status only moves forward.
`DELIVERED → OPENED → CLICKED → UNSUBSCRIBED → BOUNCED → COMPLAINED` (cold emails have no `UNSUBSCRIBED`). Every event still sets its own time and counts once.

- **Used by** cold emails, campaign emails and the email log. The rule is part of the write, so events that arrive together can't get past it.
- **A person in a cold sequence:** a bounce or complaint stops them whatever their status, also after a reply, because an out-of-office answer can resume a reply. An unsubscribe is never replaced.
- **"Stop on click"** changed everybody to `REPLIED`, also people who had unsubscribed. Now only those still in the sequence. The suppression list would still have blocked an email.
- **Opens and clicks** use the same code as the events, so an open seen by both the pixel and Resend counts once.
- **Campaign emails:** the time, the status and the counter are saved together.
- **An email whose sending isn't saved yet** (`QUEUED`) keeps its status: the save looks for it.

Statuses that are wrong already stay as they are. No migration.

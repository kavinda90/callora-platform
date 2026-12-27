# CAL-130: who may register a sender domain, and when it is given up

A domain can be registered once. One held by the wrong customer keeps its owner out.

## Acceptance criteria
1. Our own domains, and everything under them, can't be registered.
2. Nor can a name above or below a domain that we suspended, or one of our shared domains (CAL-126 Q5).
3. A customer can delete a domain that has never sent. Not one that is suspended or cooling down, or with a mailbox that we paused: that would be a way out of a stop.
4. A domain that was never verified is removed after 14 days, unless Resend says it is verified. The page says so.
5. A customer has at most five unverified domains at a time.
6. The daily job removes a deleted customer's domains, at Resend too. The name of a suspended one stays blocked.
7. Every removal leaves an audit row. If Resend can't be asked, nothing changes and it is tried again.

## Choices
- Resend first, then our row, with both the domain and its mailboxes locked. A deletion that stops halfway can be repeated.
- 14 days and five domains are our choice.

## Not in this item
- A domain that sent and is no longer wanted: its customer has to contact us. No operator tool yet.
- A registration whose answer from Resend was lost stays at Resend, and registering it again fails.

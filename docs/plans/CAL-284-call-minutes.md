# CAL-284: call minutes per month

Approved in D-034. A plan sells calls, but a long call costs more than its share of the price.

- Starter includes 600 minutes a calendar month, Pro 2,000. Trials keep their own limits, Enterprise has none here.
- The limit follows the plan's tier in `planMinutes.ts`, so no migration is needed.
- It is checked in the claim of every call, after the charge, where one customer's claims take turns. A refusal rolls the claim back and is answered like a used-up call quota: a campaign pauses, and the demo page says why.
- Minutes are the sum of the calls' saved lengths. A call counts once it has ended, so running calls can go past the limit by five minutes each at most.
- Practice calls don't count. The minutes are also checked before the spend cap is asked, and an outreach sequence pauses, so a refusal costs nothing.

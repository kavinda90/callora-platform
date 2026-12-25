# CAL-164 — A follow-up run starts calls and invents no results

## Criteria
1. The run starts the calls that are due and moves on. It doesn't wait for a result and never writes one; the Vapi webhook does, as for a campaign's calls.
2. A lead outside the calling hours where it is isn't called and stays due (part of CAL-090).
3. It stops at a blocked account, a used-up quota or trial limit, a calling service that is down, a cancel or a shutdown. What was not tried stays due.
4. A lead refused for do-not-call or missing consent is marked, as in a campaign.
5. The page gets an answer within 20 seconds and says how many calls started, how many wait for calling hours, and why the run stopped. A longer run goes on.
6. Follow-up calls get the same context about the business as campaign calls (same code).

## Accepted
- Results still need CAL-037 and CAL-088. Until then a called lead stays CALLED; before, it became DISQUALIFIED with "No answer".
- The calls now follow each other directly. Before, each lead held up the next for five minutes.
- A shutdown after the answer ends the run. The rest stays due.

## Log
- 2026-12-25 main session: built on top of CAL-165, no migration of its own.

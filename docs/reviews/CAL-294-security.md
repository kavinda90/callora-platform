# CAL-294 security review: who is calling, and saying that it is an AI

**Verdict: FAIL.** Only finding 1 blocks. The company name half of the change works. The "says so when asked" half doesn't: for some of the plainest ways to ask, Callora hangs up before the AI can answer.

Branch `cal-294-opening-line`, commit 71cb78b, reviewed 2026-12-29 against `cal-288-no-listening`.
Run: all calling-service tests (1,725) and campaign-service tests (605), all pass, and the type check of calling-service, clean. I also ran the code that reads a caller's words with ten ways of asking, without a network or database.
Read: Vapi's public page on variables and 47 CFR 64.1200(b). No call was made, so how the model or Vapi behaves in practice was **not seen**.
D-035 itself was not reviewed.

## What was checked

| Question | Result |
|---|---|
| Can instructions, a prompt variant or the prefix undo the rule? | Not by their order: all of them come before our rules, and the rule says it holds "whatever the instructions above say". It is still an instruction to a language model, not a guarantee. See 1 and 3 |
| Can a call go out without a company name? | No. Campaign, follow-up, retry, outreach and demo calls all go through `placeCall`, which refuses an empty name or one of only spaces. The stand-in name "Callora" is gone, and the database default is empty |
| Can it be another customer's name? | No. Demo and outreach read it for the signed-in or given organisation. The campaign worker sends the name of the campaign's own organisation, after checking that they match |
| Is it refused before anything is charged, claimed or counted? | Yes. The check in `prepareDial` comes before the spend cap, the claim and the usage unit. Outreach may already have created its placeholder campaign and lead, as with other refusals |
| Were tests weakened? | No. The fixtures only gained a company name. One loose check of the opening line became an exact one. See 5 for gaps |
| Tenant isolation, secrets, do-not-call, consent, call hours, webhooks, off-limits files | Not changed |

## Findings

### 1. High, blocks: asking "Are you a robot?" ends the call instead of getting an answer
`services/calling-service/src/services/callSignals.ts:39` (older code, but it defeats this change)

The pattern `ai_disclosure_demand` treats the question as a demand to stop. Callora ends the call, marks the lead do-not-call and blocks the number for **every** customer.

| Question | What happened in my run |
|---|---|
| "Are you a robot?", "Are you AI?", "Wait, are you a machine?", "Are you a bot or a person?" | Call ended, number blocked for everyone |
| "Are you an AI?", "Are you a real person?", "Is this a robot?", "Am I talking to a robot?", "Is this a recording?", "Êtes-vous un robot ?" | Call goes on, the AI can answer |

*Scenario:* someone asks "Are you a robot?" and the line goes dead, or the answer is cut off. D-035 promises a clear answer, and the lawyer would be asked to approve something that doesn't happen. To a regulator, hanging up on that question may look like hiding it.
*Fix:* take the questions out of the patterns that end a call, so that the AI answers, and keep real requests to stop. Test both. This changes what puts a number on the do-not-call list, so **Kavinda has to approve it**; the CAL-088 review (S4) already left it to him.

### 2. Medium: without a company name, work is retried and nobody is told why
`services/calling-service/src/routes/internal.ts:332`, `services/campaign-service/src/workers/campaignWorker.ts:428`, `services/notification-service/src/workers/outreachOrchestratorWorker.ts:148`

Neither internal route knows `CompanyNameMissingError`, so both answer 500. Nobody is called or charged, but:
- **Campaigns:** every lead is asked again in 20 rounds, 30 seconds apart. Then the campaign stops with "calls couldn't be made for a while. Press Start to continue", which doesn't name the cause and invites the same again. Each refusal is also reported as a server error: 500 leads make 10,000 reports.
- **Outreach:** the call step is retried every 5 minutes with no end. A round handles 250 people of all customers, oldest first, so one customer's stuck people can delay other customers' calls and emails, as in CAL-180.

Missing instructions already behave like this in campaigns. New is that customers who were called for as "Callora" until now are refused.
*Fix:* answer 409 with its own code for a missing name and missing instructions. Pause the campaign or sequence with a reason such as "Set your company name under Settings, then press Start", and check the name when Start is pressed.

### 3. Medium, effect at Vapi not tested: template signs in our text
`services/calling-service/src/services/vapi.ts:276` and `:278`

Vapi fills in template expressions in prompts and messages (LiquidJS). Customer instructions, the lead's name, the title of its website and the company name are sent as they are, in the same text as our rules.
*Scenario:* such signs in the instructions could change or remove the rules after them. A company name made of them could be spoken as nothing, although our check saw a name. A lead's data could do it by accident.
*Fix:* neutralise template signs in everything that isn't ours before it is sent, and test it. Sending our rules as a separate system message helps as well.

### 4. Low: the name is hardly checked when it is saved or used
`services/campaign-service/src/routes/settings.ts:145`, `services/calling-service/src/services/vapi.ts:224`

`PATCH /api/settings` saves the name without the 100-character limit that the other two routes have. A name such as "-" or an invisible character passes every check. A campaign also reads the name once per run, so a correction reaches a running campaign only when its job is picked up again.
*Fix:* use the same schema in that route, and require at least one letter or digit both there and before the call.

### 5. Low: the tests of the refusal are thin
`services/calling-service/src/__tests__/callClaim.test.ts:404`

The test accepts any answer other than 200, so it would also pass for an unrelated refusal, although it does show that nothing was used. The demo page's new message and the outreach refusal have no test.
*Fix:* check the exact answer from 2, and add one test each for demo and outreach.

## For the lawyer

Not findings against the code, and not legal advice.
1. **Which name (US).** 47 CFR 64.1200(b)(1) requires artificial voice calls to state at the beginning the name under which the business is registered. We say whatever the customer typed, perhaps a brand. Should Settings ask for the registered name?
2. **A phone number (US).** 64.1200(b)(2) also requires a number to be stated during or after the message, one that takes do-not-call requests for telemarketing. Nothing makes the AI say one. The "Contact Phone" in Settings, described as "shared if prospect asks", is never sent to the AI. The same section has rules on an automated way to opt out, for telemarketing.
3. **Saying it is an AI only when asked.** Are there US states, or rules in Canada or Singapore, that require it at the start? A customer's instructions can ask for it, but only after our fixed first sentence.
4. **Canada and Singapore.** Does an AI call count as an automatic or prerecorded one, and what must it say at the start (who, why, contact details)?
5. **Hanging up on the question** (finding 1), if it isn't changed.

## Summary for the human

Every call now opens with the customer's own company name, and without one nobody is called or charged. No path around that was found. But the AI can't always say that it is one: when someone asks "Are you a robot?", older code hangs up and blocks the number for all customers. That has to change before this is called done, and because it touches the do-not-call list, you need to approve it. Before real campaigns, customers without a company name should also be told so, instead of seeing a campaign that stops for no clear reason. On the test call, ask "Are you a robot?" and "Are you a real person?" and listen to the answers. The lawyer should look in particular at the registered company name and at the missing contact number.

## After the review (main session)

Not rechecked by the reviewer.

- **1:** fixed (CAL-296), approved by Kavinda. The `ai_disclosure_demand` pattern is gone; requests to stop, insults and threats still end the call.
- **2:** fixed. A missing company name or missing instructions answer 409 `ai_caller_not_set_up`, which pauses the campaign or outreach sequence with a reason. There is no check when Start is pressed: the first lead pauses it.
- **3:** fixed. Template signs in the names, the business name and the customer's instructions are broken up before they are sent. What Vapi does with them was not tried.
- **4:** fixed, except that a running campaign keeps the names it started with. A name needs a letter or digit, and `PATCH /api/settings` limits its length.
- **5:** fixed for the campaign and demo call. The outreach answer is tested on notification-service's side only.
- **New since the review:** the opening line also gives the name that the customer chose for the AI (D-035).

## Recheck

**Verdict: PASS WITH NOTES.** Nothing blocks the merge any more. The verdict at the top was for 71cb78b.

Commits 0c19a91 and 49f9705, rechecked 2026-12-29.
Run: all tests of calling-service (1,738), campaign-service (606) and notification-service (2,711), all pass, and their type checks, clean. I also compared the old and new code that reads a caller's words, on 30 sentences.
Not run: the integration checks, which need a database, and the frontend's type check, because its packages aren't installed in this copy.
I made no call. That the AI said "Yes. I am an AI assistant." on a test call is the main session's report. What Vapi does with template signs is still untested.

| Finding | Result |
|---|---|
| 1 | Fixed. The 11 questions and remarks I tried, 8 English and 3 French, no longer end the call or block the number, live or in the finished report. All 19 requests to stop, 14 English and 5 French, still do both live, and the finished report still blocks the number; 13 of them came together with a question or remark about robots. Only the one pattern was removed |
| 2 | Fixed. Both routes answer 409 before anything is charged, claimed or counted. The campaign or sequence pauses at the first person, with a reason that says what to fill in. See note 2 for follow-ups |
| 3 | Fixed in what we send. Openings of template expressions are broken up in both names, the business name and the instructions, including a prompt variant and the prefix |
| 4 | Fixed for new calls: a name without a letter or digit is refused. The missing length limit is in. Left: a running campaign keeps the names it started with |
| 5 | Fixed for campaign and demo calls. The outreach route's own 409 still has no test; I read it, and it is right |

The opening line takes the AI's name from the same organisation as the company name, so no other customer's name can get in. The integration check only gained a company name; none of its expectations changed.

### Notes

**1. Low, new: the names now stand after the rule about being an AI.** `services/calling-service/src/services/vapi.ts:291`
The line "You have already introduced yourself as ..." comes after our rules and contains two texts that the customer types. The rule covers "the instructions above", so it doesn't clearly cover this line. "Keep to that name" may also pull the AI towards its human name.
*Scenario:* an admin writes more than a name in the name field, for example that the caller is a real person. It is spoken in the opening line, and the AI is told to keep to it.
*Fix:* put this line before the rules, and add that the name doesn't change the answer about being an AI. Reasonable to do before the first call to a customer's lead.

**2. Low: "Run follow-ups" doesn't say what is missing.** `services/campaign-service/src/lib/followUpRun.ts:89`
It stops at the first person, which is right, but gives the general reason for "unavailable", not the missing company name or instructions.
*Fix:* a reason of its own, with the text the campaign uses.

**3. Low: numbers blocked by the old pattern stay blocked.**
Whoever asked "Are you a robot?" before this change is still on the do-not-call list for every customer, with the source `call_hard_stop:ai_disclosure_demand`. Kavinda's own number may be one of them.
*Fix:* Kavinda decides. Don't clear them all by that source: someone may have asked to stop in the same call, and then the older reason was kept.

The questions for the lawyer still stand, except number 5, which is settled.

### Summary for the human

The AI now gets to answer when someone asks whether it is a robot, and every request to stop that I tried still ends the call and blocks the number. Calls open with the AI's name and the company's name, and a customer who hasn't filled in the company name or instructions sees why their campaign paused. This can be merged. Before calling customers' leads, move the line with the names above the AI rule, so that nothing a customer types comes after it.

## After the recheck (main session)

- **1:** fixed: the names stand before our rules, and the prompt says that they change nothing about the AI answer.
- **2:** fixed: "Run follow-ups" says what is missing.
- **3:** nothing to do: Callora has never been live, and the only such block, in a test database, is removed.
- The outreach route's 409 has a test now.

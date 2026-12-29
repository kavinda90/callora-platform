# CAL-271 and CAL-275 security review: French outcomes, and no follow-up after an opt-out

**Verdict: PASS WITH NOTES.** It can be merged. Findings 1 and 2 are worth fixing first: both are small.

Branch `cal-271-275-french-and-followups`, commit 916212a, reviewed 2026-12-29 against `origin/main`.
Checked by reading the code and by running about 120 invented phrases and long texts through the real functions. The test suites were not run again. The race between a follow-up and an opt-out was judged from the code, not run on a database.

## What was checked

| Question | Result |
|---|---|
| Do opt-outs still win? | Yes. `callOutcome` looks for them before a booking and before every new rule. `frenchOptOut.ts` and the code that ends a call, blocks a number or marks a lead are unchanged. Objections are looked at only after the hard stop has returned |
| What does an outcome lead to? | Two things: the prompt statistics, and the outreach sequence. NOT_INTERESTED always stops the sequence, INTERESTED stops it unless the customer turned that off. It creates no contact, deal, email or call; the qualification by Gemini doesn't use it |
| Slow patterns | None. 24 repeated texts of 200,000 characters: every function took less than 30 ms |
| Tenant isolation of the follow-up | Correct. The organisation comes from the session and is in all three queries. Another organisation's lead gives 404 |
| Race with an opt-out | Closed. The condition is part of the update, so an opt-out saved first gives 409. One saved afterwards replaces the follow-up's status |
| Other ways to change the status of an opted-out lead | None that schedules a call. The retry after a call requires `doNotCall: false`; the campaign worker, the call claim and the qualification only change leads in statuses that exclude `DO_NOT_CALL` |
| Did anything depend on the old answer? | No. The answer has the same fields. Scheduling a lead whose call is unknown still works. The page shows the reason of the 409 |
| Secrets, private data, off-limits files | None |

## Findings

### 1. Medium: common French refusals count as interest
`services/calling-service/src/lib/frenchOutcome.ts:12`, `services/calling-service/src/lib/frenchOutcome.ts:23`

The words "rendez-vous", "démonstration", "rencontre" and "intéressé" alone mean interest, and the refusals before them miss usual forms. These all give INTERESTED:

- "Pas de rendez-vous", "Pas besoin de rendez-vous", "J'ai pas le temps pour une rencontre", "Non merci, pas de rencontre"
- "Personne n'est intéressé", "Rien de tout ça ne m'intéresse", "Non, ça ne m'intéresserait pas", "Je ne crois pas que ça m'intéresse"
- Summaries: "Le prospect refuse la démonstration", "Le client décline l'offre de rendez-vous", "L'assistant a proposé une démonstration. Le client a raccroché."

Before, they counted as OTHER. Now a prompt that people refuse gets a better score. If the customer turned off stopping on interest, the emails go on after a refusal, as before. English has the same weakness with "meeting", so this is no new kind of error, but the backlog row promises that refusals count as refusals.
*Fix:* add "pas de", "pas besoin de" and "pas le temps pour" before the meeting words, "personne", "rien", "jamais" and "ne crois pas que" before "interess", "interesserait pas", and the present tense "refuse" and "decline" after "client", "prospect" or "il/elle". Look for "non merci" before a meeting word alone. Add these phrases to the test.

### 2. Medium: English sentences with "a decline" or "a refuse" now count as a refusal
`services/calling-service/src/lib/frenchOutcome.ts:16`

`(a|ai|avons) (refuse|decline)` is written for "a refusé", but without accents it is also English. "We had a decline in sales, so I'm interested" and "There has been a decline, call me back" gave INTERESTED on `main` and give NOT_INTERESTED now. An interested person's sequence is stopped, and the call counts against the prompt. The live objection says "no_need" as well.
*Fix:* require a French word before it ("client a", "il a", "j'ai", "nous avons"), or test for the accent before `plainFrench` removes it. Add both sentences to the test.

### 3. Low: "demonstration" is also an English word
`services/calling-service/src/lib/frenchOutcome.ts:23`

"I don't have time for a demonstration" and the summary "The assistant offered a demonstration. The line was cut." now give INTERESTED; before, they gave OTHER.
*Fix:* count it only after a French word ("une", "la", "votre").

### 4. Low: "plus" that means "more" counts as a refusal
`services/calling-service/src/lib/frenchOutcome.ts:9`, `services/calling-service/src/lib/frenchOutcome.ts:14`

"Je suis de plus en plus intéressé", "Ça m'intéresse plus tard", "Je veux plus d'informations" and "On veut plus de clients, ça m'intéresse" give NOT_INTERESTED. So does "Je veux pas de contrat, mais ça m'intéresse". The sequence stops. That is the safer mistake, but interested people are lost.
*Fix:* skip "de plus en plus", "plus tard", "plus que", and "veux plus de/d'" without "ne".

### 5. Low: the tests don't cover the parts that connect the pieces
`services/calling-service/src/__tests__/frenchOutcome.test.ts:38`, `tests/integration/lead-isolation.check.mjs:129`

- The objection tests call `objectionInFrench` directly. No test sends a French turn through `handleTranscriptTurn`, so removing the call in `callSignals.ts:352` would go unnoticed.
- The follow-up test marks the lead before the request. It proves the 409, not the claim "also if they ask in that moment": a check before an unconditional update would pass too. It also sets both the mark and the status, so losing one of the two conditions would go unnoticed.

*Fix:* one French turn in the call signal tests; a follow-up that waits on a locked lead row while the opt-out is saved; one case with only the mark.

### 6. Low, not from this branch: numbers on a do-not-call list can still be scheduled
`services/lead-service/src/routes/leads.ts:66`

Only the mark on the lead itself is checked. If the number is on the blacklist, on a do-not-call list, or marked on another lead, the follow-up is saved and shown as waiting. Nobody is called: all four lists are checked before every call (`services/calling-service/src/compliance/optOut.ts`). The window also still offers opted-out leads (`frontend/src/components/schedule-followup-modal.tsx`), and says why only after saving.
*Fix:* leave marked leads out of the list. Checking the lists here is optional.

## Summary for the human

Nobody who asked not to be called becomes reachable through this change, and a follow-up can no longer hide such a request. French calls are now judged, but not yet reliably: several everyday refusals count as interest, and two English words are mistaken for French refusals. That affects statistics and whether an email sequence stops, not who may be called. I recommend fixing findings 1 and 2 before merging; the rest can go on the backlog.

## After the review (main session)

Not rechecked by the reviewer.

- **1, fixed:** all listed refusals count as refusals and are in the test. A meeting counts as interest only if the person wants or accepts one, not if it is only named.
- **2, fixed:** "refuse" and "decline" need a French word next to them. Three English sentences are in the test.
- **3, fixed** with 1.
- **4, fixed,** except "Je veux pas de contrat, mais ça m'intéresse": it still counts as a refusal, as the same sentence does in English.
- **5, fixed:** a French objection goes through the live-call code; a follow-up waits on a locked lead while the opt-out is saved, on a real database; each of the two marks is tested alone.
- **6, partly:** the window no longer offers leads marked do-not-call. Numbers that are only on a list can still get a follow-up; the call is refused, as before.

# CAL-262 — review of the homepage claims

**Verdict: PASS WITH NOTES** (commit e42ad85 against `origin/main`, 2026-12-28)

The change only alters texts and removes invented figures. No logic, secret, personal data or off-limits file is touched.
Every removed claim deserved to go. One new sentence isn't true today (finding 1) and should be changed before merging.

Checked by reading the code. The calling-service tests (1207) and the frontend typecheck pass. No page was opened in a browser.

## Findings

1. **Medium, fix before merging:** `frontend/src/components/marketing/FAQ.tsx:10` and `frontend/src/app/page.tsx:43`: "go through the whole flow without calling anyone".
   Practice mode doesn't cover the whole flow. The consent check comes before the practice branch (`services/calling-service/src/services/vapi.ts:181` and `:225`), and nothing records consent (CAL-095).
   So starting a campaign is refused in practice mode too (`services/campaign-service/src/routes/campaigns.ts:377`). Only the demo call works. A made-up call also books nothing in the calendar.
   *Failure:* a trial customer follows this answer, starts a campaign and gets "None of these leads has consent".
   *Wording:* "You start in sandbox mode, where calls are made up and nobody is called. Try a demo call there first, and switch sandbox mode off when you want real calls."
   This also uses the name the customer sees: the app, the sign-up page and `Pricing.tsx:65` all say "sandbox", none says "practice mode".
2. **Low:** `FAQ.tsx:18`, `page.tsx:51` and `Compliance.tsx:8`: "allowed local hours", "Calls only at allowed local times".
   Every real call is checked against set hours in the person's local time, so the control is real. "Allowed" also says that the hours are legally right, and the code says that the lawyer has yet to confirm them
   (`shared/src/callCountries.ts:5`; `shared/src/callWindow.ts:5-7`). US hours are the same on every day of the week.
   *Wording, FAQ:* "and calls only within set hours in that person's local time". *Tile:* "Calls only within set local hours."
3. **Low:** `FAQ.tsx:18`, `page.tsx:51` and `Compliance.tsx:7`: the do-not-call lists.
   True as written: the customer's lists and Callora's own are read before every call, and the call is refused if one can't be read. National registers aren't checked (`services/calling-service/src/compliance/ftcFallback.ts:28`).
   The privacy policy still says that Canada's is (CAL-263), so a reader may assume it.
   *Wording, add to the FAQ:* "It doesn't check national do-not-call registers; that is up to you."
4. **Low:** `FAQ.tsx:18`, `page.tsx:51` and `Compliance.tsx:9`: "Someone who asks not to be called again is added to the list."
   True for clear requests in English and for common ones in Spanish. An unclear one blocks the number for that customer only. French isn't recognised (`services/calling-service/src/lib/callOutcome.ts:17-52`), although Quebec is called.
   *Wording:* "When someone clearly asks not to be called again, Callora adds the number to its list." French needs its own backlog item.
5. **Low, a removed claim that is still in the code:** `frontend/src/app/(marketing)/layout.tsx:8`: "CASL and PDPA compliant".
   The pricing page replaces this description with its own, so no visitor sees it today. A new page in that folder without its own description would show it.
   *Wording:* leave the sentence out.

## The new texts

| Text | Result |
|---|---|
| Practice mode: calls are made up, can be switched off | True, on by default. "Whole flow" isn't (finding 1) |
| AI voice that answers what the person says | True: each call is led by a language model. No claim about quality is left |
| Do-not-call lists before every call | True. There is one place that dials, and it checks again just before the call |
| Local hours | True as a control; the word "allowed" isn't confirmed (finding 2) |
| Opt-outs | True for clear requests, with the limits in finding 4 |
| "You are responsible for having consent" | Fine as information; the lawyer should see it with the privacy policy. Callora refuses calls without recorded consent, and customers can't record it yet (CAL-095) |
| Tile "Tenant isolation enforced at every query" | Unchanged and absolute. This review didn't check every query. Safer: "Your data is kept apart from other customers' data." |

The FAQ and its copy in `page.tsx` are identical, word for word (compared by script).

## Removed claims elsewhere

- Not found on any other public page: the share of calls that sound human, the setup time in minutes, the check of numbers with carriers, AWS and AES-256, consent logging, local numbers, the call count and the live call.
- "All systems operational" remains on `/status`, where it comes from a live check. That is right.
- The sign-up page says "ready in minutes" (`frontend/src/app/(auth)/register/page.tsx:86`). It is softer than the removed "under 10 minutes", but nobody has measured it either. *Wording:* "Your AI sales rep."
- The privacy policy's claims about encryption and Canada's do-not-call list are known (CAL-263) and wait for the lawyer.
- Comparison table and hidden testimonials: nothing new. They wait for the owner.

## Summary

The homepage is clearly more honest after this change, and nothing in it can break the product. Before merging, change the answer about practice mode: it promises that a customer can try the whole flow, but campaigns are
refused until consent can be recorded. The other notes are small changes of wording that keep the page from promising more legal protection than Callora gives today. Real calls still depend on CAL-095 (consent) and
CAL-228 (phone numbers), so the page shouldn't be used to win customers before those are done.

## After the review (main session)

Not rechecked by the reviewer.
- **1-3, 5:** changed as suggested, also the tile about keeping customers' data apart.
- **4:** changed as suggested; French is CAL-266.
- **"Ready in minutes"** on the sign-up page is gone.

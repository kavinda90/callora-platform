# CAL-173 — Calls to the US, Canada and Singapore

Decision D-022. Rule: `shared/src/callCountries.ts`; hours of the US stay in `callWindow.ts`.

| Where | Weekdays | Saturday | Sunday | Time zone |
|---|---|---|---|---|
| Canada | 9:30-20:00 | 10:00-17:00 | 13:00-17:00 | of the area code's province; all of them, if it has several |
| Singapore | 9:00-20:00 | 10:00-18:00 | 10:00-18:00 | Singapore |

- A province or state stored for the lead counts too, as for the US: a call must be allowed in both.
- The time zone is the one of the number. In Ontario only area code 807 counts as the north-west, so somebody there with
  another Ontario number can be called from 8:30 their time in summer.
- A US number whose area code we don't know keeps the strict hours, also if a state or province is stored for the lead.
- A Singapore number needs its "+65". Typed as "65 9876 5432" it is refused, since it could be a number in Alabama.
- Other countries, also those that share +1, are refused before anything is claimed or charged.
- **Canada:** sources agree on 9:00-21:30 and 10:00-18:00 at weekends for telemarketing, but not on Sundays and holidays. An
  older CRTC sheet gives 9:30-20:00 for calls. The CRTC's site couldn't be read by a program, so the strictest hours were taken.
- **Singapore:** the PDPC's guidelines on the Do Not Call rules (1 February 2021) name no hours. Ours are a choice.
- BC, Alberta, Manitoba and others keep summer time all year from 2026. With older time zone data on a server, calls start
  up to an hour later there, never earlier.

## For the lawyer, before the first call there
1. Canada: the hours, holidays and Sundays; whether an AI voice counts as an automatic dialling device, which needs express
   consent, also for businesses; registration with the National DNCL, and who registers: Callora or each customer.
2. Singapore: the DNC Registry must be checked within 21 days before a marketing call, unless there is clear consent in
   writing or another lasting form. Calls to a business for its own purposes are not covered by that rule. Callora doesn't check the registry.
3. Singapore: the caller must say who they are and how to reach them, and must not hide their number.
4. Until then `consentGiven` is still asked for every call (CAL-095).

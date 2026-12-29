# CAL-261: monthly limits for searches, AI and email

Approved by Kavinda on 2026-12-29 (D-033).

| Plan | Lead searches | AI tokens | Emails |
|---|---|---|---|
| Starter | 150 (`maxPlacesPerMonth` 3,000) | 10 million | 5,000 |
| Pro | 750 (15,000) | 50 million | 25,000 |

- Google bills a search and not its results, so each answered search counts as 20, also when it finds fewer or none.
- The limits were already checked before each search, AI request and customer's email; the plans just had no numbers.
- Our own emails to a customer (`evenIfBlocked`: password, payment, team) are counted but never refused because of the limit.
- Trials keep their own limits (`TRIAL_LIMITS`).
- `seed/plans.js` gives new plans these numbers. It doesn't change existing ones: `PUT /api/platform/plans/:tier` now takes the three fields.
- **At deploy:** if the plans already exist in the live database, set the three numbers for Starter and Pro.

Not in here: limits per API key.

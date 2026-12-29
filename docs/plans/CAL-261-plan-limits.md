# CAL-261: monthly limits for searches, AI and email

Approved by Kavinda on 2026-12-29 (D-033).

| Plan | Lead searches | AI tokens | Emails |
|---|---|---|---|
| Starter | 150 (`maxPlacesPerMonth` 3,000) | 10 million | 5,000 |
| Pro | 750 (15,000) | 50 million | 25,000 |

- Google bills a search and not its results, so each answered search counts as 20, also when it finds fewer or none.
- The limits were already checked before each search, AI request and customer's email; the plans just had no numbers.
- Our own emails to a customer (`evenIfBlocked`, such as team invitations) are counted but never refused because of the limit. Payment emails and auth-service's password and sign-up emails aren't counted at all, as before.
- Trials keep their own limits (`TRIAL_LIMITS`).
- `seed/plans.js` gives new plans these numbers. It doesn't change existing ones: `PUT /api/platform/plans/:tier` now takes the three fields.
- **At deploy:** if the plans already exist in the live database, set the three numbers for Starter and Pro. Then the admin's Plans page must show 150 and 750 lead searches.

Not in here: limits per API key.

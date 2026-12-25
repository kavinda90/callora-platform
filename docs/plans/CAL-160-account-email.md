# CAL-160 and CAL-161 — One account per address, confirmed by its owner

## Criteria
1. New accounts are stored with the address in lower case. Sign-up, login, forgotten password, resend and the admin login find the account however the address is typed.
2. An account stored with capitals from before keeps working as it is stored. Going live: none should exist (check on CAL-030).
3. Opening the verification link changes nothing. The address is verified by a button and the account's password. The API has no GET for it any more.
4. The owner of an address that a stranger signed up with can take the account over: reset the password, then verify. The stranger's password then stops working.

## Accepted
- Someone who types the password wrongly can try again with the same link. Guessing needs the link, and the login limit per visitor counts these requests.
- Old accounts that differ only in capitals are not merged.

## Log
- 2026-12-25 main session: built, no migration.

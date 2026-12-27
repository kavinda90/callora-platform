# CAL-154: a limit on wrong passwords per account

## Acceptance criteria
1. 20 wrong passwords an hour per account, whatever addresses they come from, for customers and for the admin login.
2. Strangers can't lock an owner out: an address that signed in within 30 days has an allowance of its own (also 20), and a password reset makes the owner's address known.
3. The answers don't show whether an account exists.

## Choices
- In `shared/src/auth/loginGuard.ts`, because both logins need the same rules. In memory, as the other login limits: each service runs in one process. After a restart the counts start again and no address is known.
- An account that is being attacked refuses the right password from an unknown address too. Otherwise the limit wouldn't limit anything.
- The admin login has no password reset. During an attack an operator on a new address waits, or restarts `edge`.

## Not in this item
- Two-factor login, and a message to the owner about wrong passwords.

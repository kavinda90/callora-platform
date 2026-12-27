# CAL-154 security review: a limit on wrong passwords per account

Branch `cal-154-login-limit`, commit f51b320 against `origin/main`. Reviewer: security-reviewer, 2026-12-27.

**Verdict:** PASS WITH NOTES. Fix finding 1 before merging; the rest can follow.

*Run* means the services' tests, or the real edge bundle built from this branch on loopback with a stand-in for the database. *Read* means by reading only. No vendor or database was used.

## Findings

### 1. Medium, new: the memory limit counts names, not their size
`shared/src/auth/loginGuard.ts:52` keeps the account name as it was sent, for an hour. `MAX_COUNTS` (line 19) limits how many, but neither login limits the length (`services/auth-service/src/routes/auth.ts:179`, `services/platform-service/src/routes/platform-auth.ts:18`). Both accepted a very long name, and the guard kept all of it (*run*). Enough of them could use up the memory of `edge`, which stops the whole API, and the restart also clears the counts.
*Fix:* store a SHA-256 of the name in `key()` and in `known`, or refuse names over 254 characters with the usual 401 before `take`. Add a test.

### 2. Low, new: a password reset keeps the addresses that were known before
`services/auth-service/src/routes/auth.ts:409` only adds an address. Someone who knew the old password keeps an allowance of their own for up to 30 days after the owner reset it (*run* on the guard). The same goes for whoever signed up with the owner's address first, because line 188 comes before the check that the address is verified (*read*). They still have to guess the new password, at 20 tries an hour per known address, and at most 20 addresses are known.
*Fix:* on a reset, forget the account's known addresses before remembering the new one.

### 3. Low, new: a reset doesn't help an owner who used up their own allowance
`shared/src/auth/loginGuard.ts:64`: `remember` leaves the count of a known address as it is. An owner who mistyped 20 times at a known address resets the password and is still refused for up to an hour, though the login page says that a reset lets them in now (*read*).
*Fix:* on a reset, also delete the count of that account and address. One method for findings 2 and 3 is enough.

### 4. Low, new: no test holds the visitor's address in the edge bundle
The tests set `trust proxy` on the service's own app (`services/auth-service/src/__tests__/loginGuard.test.ts:9`, `services/platform-service/src/__tests__/loginCase.test.ts:22`). In production it comes from the bundle. It works today (*run*), but if it broke, all visitors would look like one address, and that address would be known.
*Fix:* one case per login in `tests/rate-limits.test.ts`, which already loads the real bundle.

## Older than this branch
- **Low, CAL-162:** the time a login takes shows whether an account exists, because an unknown name gets no password check (`auth.ts:184`, `platform-auth.ts:37`). *Read.* The new refusal comes before the lookup and doesn't add to this.

## Answers
- **The visitor's address.** Both mounted apps take over the bundle's setting: `req.ip` was the last forwarded address, and an address put in front of it changed nothing (*run*). Caddy overwrites the header, and the customer login, admin login and password reset all pass it on (*read*).
- **Ways around the limit.** Of 30 tries at once from 30 addresses, 20 were checked and 10 refused, on both logins (*run*). Capitals, spaces and a list instead of text reach the same count or are refused (*run*). An IPv6 network counts as one address (*run*, tests). A right password gives back only its own try, and signing in to one's own account changes nothing for another.
- **Locking out.** As the plan says. A stranger can block sign-in from unknown addresses, but not from a known one (*run*), and a customer can reset the password (*run*, tests). An operator on a new address must wait or restart `edge`. A restart also forgets every known address, so an operator should sign in straight after it.
- **Whether an account exists.** Same answers and same limit for unknown names (*run*, tests).
- **Cost under a flood.** 200,000 different short names took 0.2 seconds in total, the slowest single one 6 ms (*run*). An account at its limit is not pushed out by invented names (*run*, tests).
- **Other places.** Verifying an address also checks a password, but needs the random token from the email first. Reset and verification tokens are 256 random bits. The cold-email admin token has only the limit per address, which is enough if it is long and random. No two-factor route exists yet; it will need this limit too (*read*).

## Checks
All 265 auth-service tests and the 6 of the admin login pass; shared and both services typecheck (*run*). The frontend, two changed texts, was only read. No off-limits file, migration, dependency or secret in the diff. The uncommitted generated Prisma files aren't part of the branch.

## Summary for the human
The limit works on both logins in the real production bundle, and strangers can't lock out an owner who signs in from a usual address. One thing should be fixed before merging: very long invented names can fill the server's memory. The reset should also forget old addresses and give the owner a fresh allowance, which is a small change in the same place.

## After the review (main session)
All four are fixed, each with a test: names are kept as a hash, a password reset forgets the addresses known before and starts the owner's afresh, and `tests/rate-limits.test.ts` tries both logins in the real `edge` bundle.

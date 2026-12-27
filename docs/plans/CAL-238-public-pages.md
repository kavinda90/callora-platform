# CAL-238: a lead's website is read from public addresses only

## Acceptance criteria
1. The website named in a lead's notes is read only if every address of its name is public, for each redirect too.
2. The connection goes to the address that was checked. At most three redirects, one time limit, 250 KB, and only HTML.
3. The log holds the organisation and a code, never the website (CAL-194).

4. Reading the title and meta tags takes a time that grows with the page's length only.
5. One organisation has at most three lookups by hand under way; a fourth answers 429.

## Plan
- The checks of the customers' webhooks (CAL-037) move unchanged from crm-service to `shared/src/publicDestination.ts`. **Shared
  change:** a copy in lead-service could fall behind the original, and services don't import each other. crm-service keeps its sender.
- `lead-service/src/lib/publicPage.ts` reads a page with them. `http` is allowed here, since many small businesses have no `https`.

## In the same branch
- CAL-194: a lead that can't be counted no longer loses the rest of a paid search.
- CAL-196: a search text that Google refuses no longer counts towards stopping lead search for everybody.

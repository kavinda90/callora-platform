# CAL-182: nightly scoring is shared fairly, a weekly digest goes out once

## Acceptance criteria
1. The night's 500 calls are shared between customers one by one in turn; what one doesn't need goes to the others. The newest calls come first, and calls already scored take no place.
2. One customer whose calls can't be read doesn't stop the others.
3. A digest's email is claimed (`emailedAt`) before it is sent. Two runs at once send one. If it certainly wasn't sent the claim is given back; if the process stops in between, it isn't sent again and can still be opened.

## Not changed
- Shares are worked out once: what a customer at its AI limit can't use is not handed on that night.
- With more than 500 customers with calls in a night, some get none, and it may be the same ones each night. Change it before there are that many.
- A digest whose claim was given back is sent only if the job runs again in the same week, as before.
- 500 in all: campaign calls wait on the same queue while the job runs.
- Two runs at once may still both ask Gemini for the same digest. The job is scheduled once.

## Models (Google's deprecations page, 2026-12-27)
- `text-embedding-004` was shut down on 2026-01-14. Transcript search is off (D-016); its replacement is part of switching it on: `gemini-embedding-2` with 768 dimensions, and every stored vector made again.
- `gemini-2.5-flash-lite` has no shutdown date, but needs "prior Gemini 2.5 model usage": CAL-240.

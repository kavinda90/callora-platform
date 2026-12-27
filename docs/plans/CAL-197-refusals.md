# CAL-195 and CAL-197: refusals that say why, and limits that count

## Acceptance criteria
1. A customer who asks too often, or whose organisation is blocked, sees why, wherever the page shows explanations.
2. While a demo call runs, "too many requests" makes the page ask again; it doesn't stop following the call.
3. The development gateway's limits per organisation use the names platform-service knows. The hourly one counts new campaigns, not every change to one.

## Plan
- `frontend/src/lib/refusal.ts` explains the answers that all services give in the same words; `lib/api.ts` uses it when the API gives no text of its own. One place instead of ten services.
- api-gateway: the two bucket names, and `exact` for the campaigns limit. Production (`bundles/edge`) has no such limit and needs none: a new campaign costs nothing, and starts, calls and searches check quota and spend cap in the services.

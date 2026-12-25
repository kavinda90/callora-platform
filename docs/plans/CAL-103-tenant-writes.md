# CAL-103 — Writes that aren't limited to the caller's organisation

needs-approval: no (bug fix, CLAUDE.md rule 1) · type: security · owner: backend-dev · services: notification, crm, campaign, lead, calling (more than one, allowed for this item)

## Problem
From `docs/reviews/CAL-098-security.md`, findings 4 to 6: a route checks the record in the URL, then changes another one by its ID alone, or saves an ID from the body without checking whose it is.

## Change
The organisation comes from `req.user` (on the internal scrape route, from the verified caller). Another organisation's ID answers 404, the same as one that doesn't exist. No schema or `shared/` change.

- Sequence steps (cold and outreach): `updateMany` / `deleteMany` on step, sequence in the URL and organisation.
- Cold and outreach recipients: every `contactId` and `leadId` must be the organisation's own (`lib/ownership.ts`), or nothing is saved.
- Email campaigns: PATCH checks `listIds`. Detail, send and the worker ignore a stored link to another organisation's list.
- Email automations: every `templateId` must be the organisation's own. The worker already refused it at send time.
- Cold reply worker: ignores a stored contact or lead of another organisation.
- Deals, tasks, notes: `contactId`, `leadId`, `assignedToId` checked. PATCH of a deal or task that isn't the caller's is now 404 (was 200 with nothing changed).
- Contact detail: linked leads, deals, tasks and notes are filtered by organisation.
- Coaching `generate`: an admin's `userId` must be a user of the organisation.
- `/internal/scrape`: `campaignId` must belong to `organizationId`.
- Local-presence numbers: a Vapi number ID that our database gives to another organisation or the pool is refused.
- `tests/tenant-writes.test.ts` reads the route files and fails on the simple forms of both mistakes. Its header says what it can't see. Two lookups that were already safe (blacklist delete, cold sender edit and delete) now put the organisation in the query so that it passes them.

## Write routes and results
`fixed` = changed here. `query` = the organisation is in the query. `first` = looked up with the organisation, then written by that record's ID. `own` = touches only the caller's organisation or user, no record ID from the request. `none` = no tenant login, listed under "Not included" where it matters.

| Route | Result |
|---|---|
| **notification** `/api/cold-email/sequences`: POST `/` | own |
| PATCH `/:id`, POST `/:id/steps`, `/:id/recipients/import`, `/:id/launch`, `/:id/pause`, `/:id/resume` | first |
| PATCH, DELETE `/:id/steps/:stepId` | fixed |
| POST `/:id/recipients` | fixed (`contactId`, `leadId`; the `contactIds` form was already scoped) |
| POST `/_verify-preview`, `/_lint-preview` | own |
| `/api/outreach/sequences`: POST `/` | own |
| POST `/:id/steps`, `/:id/launch`, `/:id/pause`, `/:id/resume` | first |
| PATCH, DELETE `/:id/steps/:stepId`, POST `/:id/recipients` | fixed |
| `/api/cold-email/domains`: POST `/` | own |
| POST `/:id/verify`, `/:id/senders` | first |
| `/api/cold-email/senders`: PATCH, DELETE `/:id` | first (query form changed) |
| `/api/email-marketing`: POST `/campaigns` | first (`listIds` checked, 400 as before) |
| PATCH `/campaigns/:id` | fixed |
| POST `/campaigns/:id/send` | first; fixed for a stored foreign link |
| DELETE `/campaigns/:id`, POST `.../schedule`, `.../pause`, `.../resume`, `.../test-send` | first |
| POST `/lists`, `/templates` | own |
| PATCH, DELETE `/lists/:id`, `/templates/:id`; PATCH `/automations/:id/activate` | query |
| POST `/lists/:id/contacts`, `/lists/:id/import`; DELETE `/lists/:id/contacts/:memberId` | first |
| POST `/automations`, PATCH `/automations/:id` | fixed (`templateId`) |
| `/api/cold-email/admin/*` | none (platform admin) |
| Resend webhooks, unsubscribe, tracking, `/internal/send-email`, `/internal/outreach/call-result` | none |
| **crm** POST `/api/deals`, `/api/tasks`, `/api/notes`; PATCH `/api/deals/:id`, `/api/tasks/:id` | fixed |
| DELETE `/api/deals/:id`, `/api/tasks/:id`, `/api/notes/:id`, `/api/contacts/:id`; PATCH `/api/tasks/:id/complete`, `/api/notes/:id`, `/api/contacts/:id` | query |
| POST `/api/contacts` | own |
| DELETE `/api/privacy/delete` | own |
| `/api/webhooks`: POST `/`; zapier subscribe, unsubscribe | own / query (organisation from the Zapier token) |
| PATCH, DELETE `/:id`; POST `/:id/regenerate-secret`, `/:id/test`, `/:id/deliveries/:deliveryId/redeliver` | query / first |
| `/api/ghl`: POST `/connect`, PATCH, DELETE `/connection`, PUT `/field-map`, POST `/bulk-import` | own |
| POST `/sync/contacts/:ghlId` | own connection; the ID is GHL's |
| POST `/sync/custom-fields/:contactId` | `ghlSync` drops a contact of another organisation; answers `ok` either way |
| GHL webhook, OAuth callback, `/internal/ghl/push/*` | none (the push functions compare the organisation) |
| **campaign** POST `/api/campaigns` | own |
| PATCH `/:id/followup-settings`, POST `/:id/import`, `/scrape`, `/call`, `/call-leads`, `/cancel`, `/followups` | first |
| PATCH `/api/settings`, `/settings/ai-caller`, POST `/api/onboarding/sandbox`, `/templates/:slug/clone` | own (templates are global) |
| POST `/api/settings` | writes nothing (410) |
| PATCH `/api/settings/team/:userId/role` | first |
| POST `/api/coaching/generate` | fixed |
| **lead** PATCH `/api/leads/:id/schedule-followup`, POST `/:id/enrich`, `/:id/intent` | first |
| POST `/api/blacklist`, DELETE `/api/blacklist/:id` | own, first (query form changed) |
| `/api/v1/*` | read only |
| `/internal/scrape` | fixed |
| `/internal/qualify` | query |
| **calling** `/api/call-config`: POST `/availability`, `/pricing`, `/escalation`, `/prompts`, `/calendar/connect` | own |
| PATCH, DELETE on `availability`, `pricing`, `escalation`, `prompts`; DELETE `local-presence/:id`, `calendar/connections/:id`; POST `local-presence/:id/quarantine`, `release-quarantine` | query |
| POST `local-presence`, PATCH `local-presence/:id` | fixed (`vapiPhoneNumberId`) |
| POST `/shadow-runs`, `/transcript-search/reindex/:callLogId` | first |
| POST `/api/compliance/dnc`, `/dnc/import`; DELETE `/dnc/:id`, `/suppressions/:id` | own, first |
| POST `/api/demo/call`, `/api/vapi/sync` | own |
| Calendar OAuth callback | none (signed state) |
| Vapi webhook and in-call tools | organisation from the stored call; no tool takes a record ID |
| `/internal/call` | query |
| `/internal/outreach-call`, `/internal/numbers/*`, `/internal/provision-number` | none |
| **auth** POST `/api/developer/keys`, DELETE `/keys/:id`; `/api/me/*` writes | own, query |
| Register, login, verify, password reset | none (before login) |
| **billing** POST `/checkout`, `/portal`, `/credits/*` | own (Stripe refuses another customer's payment method) |
| Stripe webhook, `/internal/*` | none |
| **analytics** | no write routes; reads are filtered by organisation |
| **platform** `/api/platform/*` | super admin only |
| `/internal/rate-limit/:orgId/:bucket/increment` | none (CAL-082) |

## Not included
- Internal routes have no login and take the organisation from the caller (CAL-082).
- The `query` deletes and edits in crm answer 200 when nothing matched, for a foreign ID as for a missing one. Nothing changes or shows. Making them 404 would change what a repeated delete answers.
- A Vapi number ID that isn't recorded in our database is still accepted, for example the platform's default number (`VAPI_PHONE_NUMBER_ID`). Whether a tenant may add numbers by ID at all is a product decision.
- Paging cursors on several list routes (not on suppressions, CAL-055) may name another organisation's row. Only the caller's rows come back, but where the page starts depends on that row.
- Rows stored wrongly before this change still show on deal and task pages and count in that organisation's cost, funnel and coaching figures. Before go-live, check any database with real data:
  `select d.id from "Deal" d join "Contact" c on c.id = d."contactId" where c."organizationId" <> d."organizationId";`
  and the same for `Task` and `Note` (`contactId`, `leadId`), `Deal` and `Task` (`assignedToId` to `User`), `EmailCampaignList`, and `ColdRecipient` and `OutreachRecipient` (`contactId`, `leadId`).

## Log
- 2026-12-25 backend-dev: built. `tsc --noEmit` passes for the five services; tests pass (notification 769, crm 101, campaign 47, lead 56, calling 274, root 956). Sixteen fixes undone one at a time each fail a two-organisation test. Run against an in-memory stand-in for Prisma, not a real database. On the base commit the static check reports 22 lines, the known places among them.

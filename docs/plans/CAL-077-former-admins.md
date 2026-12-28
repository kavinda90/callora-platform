# CAL-077: former admins, and GoHighLevel "coming soon"

Decided in D-026.

## Former admins
- One transaction, under a lock on the customer's row, checks that the caller is still an admin and that one is left, changes the role,
  signs the person out, revokes the API keys they made and writes `TEAM_ROLE_CHANGED` (roles and counts, no names). When the admin role is
  lost, it also removes the customer's Zapier token; a new one is made when an admin next asks for the address, under the same lock.
- A promotion revokes the person's old keys too, so that none from an earlier time as admin revives.
- `apiKeyAuth` also refuses a key whose creator isn't an admin now. That covers keys of people who lost the role before this change, and a
  key made in the same moment. A key whose creator is gone still works: there is nobody whose role could say otherwise.
- The team page asks first and says what stops.
- Not changed: webhooks that the person added, by hand or through Zapier, keep sending. The dialog says so.

## GoHighLevel
- Without a connection the page says "Coming soon" instead of offering the button. An existing connection can still be managed.
- The routes and the code stay for CAL-239 and CAL-030. The public docs no longer promise the integration.

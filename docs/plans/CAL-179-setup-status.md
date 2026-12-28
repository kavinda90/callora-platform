# CAL-179: onboarding is told whether the phone number is ready

The onboarding page waits for `TenantProvisioning.status`, but nothing ever changed it, so it would wait forever even after a number was bought. Buying stays off.

- **Buying:** `PROVISIONING` when it starts, `READY` with the number in the same transaction that saves it. A number that was already there also counts as ready.
- **Failure:** `FAILED` once the queue has given up, with a plain text. The vendor's error is only in the log.
- **Try again** (auth-service): the status changes before the job is queued. Before, the page read the old failure again and stopped waiting.
- **No dead end:** "Try again" has no 24-hour limit any more, and also works when a setup has stood still for an hour because its process died.
- **Buying switched off:** back to `PENDING`. The page then says that it takes longer than usual.
- **Release:** back to `PENDING` without the number, so that a customer who comes back can start again.

The other half of CAL-179, up to five numbers from one failing replacement, was solved by CAL-228 and CAL-246. No migration.

Not here, with CAL-107: the order of the onboarding steps, and the page itself. It stops asking after 5 minutes, but the queue gives up after 15; and after a reload it starts at the beginning, where a setup that has begun is refused.

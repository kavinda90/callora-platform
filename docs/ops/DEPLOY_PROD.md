# Production deploy runbook — `coldcalling.redotglobal.agency`

End-to-end runbook for the AWS EC2 + GitHub Actions + GHCR + Caddy + Docker
Compose deploy. Topology:

```
Run workflow (Deploy) ─▶ Actions builds 4 images (edge/core/io/frontend)
                       ─▶ pushes to GHCR (private, repo-scoped)
                       ─▶ SSHes to VPS
                       ─▶ pulls images, retags, runs prisma migrate deploy
                       ─▶ docker compose up -d
VPS (<VPS_HOST>): Ubuntu 24.04 — 2 vCPU / 3.7 GiB RAM / 19 GB disk
   ├─ Caddy (80/443) ──▶ /api/*  ──▶ edge:4000
   │                  └─▶ /     ──▶ frontend:3000
   ├─ edge / core / io   (3-bundle compact deploy)
   ├─ db (postgres-15)   (named volume `pgdata`)
   └─ redis              (named volume internal)
```

---

## One-time setup

Do these steps in order. Most of the work is automated by
`scripts/deploy/vps-bootstrap.sh`.

### 1. VPS bootstrap

SSH to the VPS:

```bash
ssh <VPS_USER>@<VPS_HOST>
```

Pull and run the bootstrap script (idempotent — safe to re-run):

```bash
curl -fsSL https://raw.githubusercontent.com/Fiti-git/callora-platform/main/scripts/deploy/vps-bootstrap.sh \
  | bash
```

It installs Docker, adds 4 GB swap, configures UFW (22/80/443), enables
fail2ban, creates `/srv/callora/`, and stops the legacy nginx.

> ⚠️ The repo is **private**, so the raw URL above will return 404 until
> you've done step 2. Either run the bootstrap by `git clone`-ing the repo
> first (step 2) and then `bash scripts/deploy/vps-bootstrap.sh`, or use
> a personal access token in the curl URL.

After bootstrap, **log out and back in** so the `docker` group takes effect.

### 2. Clone the repo on the VPS (with auth)

The deploy workflow does `git fetch && git reset --hard origin/main` on the
VPS, so the VPS needs a clone with read access to the private repo. Two
options:

**Option A — Deploy key (recommended).** Generate a dedicated SSH key on the
VPS and register the public half as a deploy key on GitHub:

```bash
# on VPS
ssh-keygen -t ed25519 -f ~/.ssh/callora_deploy -N "" -C "callora-deploy"
cat ~/.ssh/callora_deploy.pub
```

Copy the printed public key to GitHub:
**Settings → Deploy keys → Add deploy key** on `Fiti-git/callora-platform`.
Title: "VPS deploy key — read-only". Paste the key. **Do NOT** check "Allow
write access".

Tell ssh to use this key for github.com:

```bash
# on VPS
cat >> ~/.ssh/config <<'EOF'
Host github.com
  IdentityFile ~/.ssh/callora_deploy
  StrictHostKeyChecking accept-new
EOF
chmod 600 ~/.ssh/config

# Verify
ssh -T git@github.com   # expect: "Hi Fiti-git/callora-platform! ..."
```

Now clone:

```bash
git clone git@github.com:Fiti-git/callora-platform.git /srv/callora/repo
```

**Option B — Personal access token in HTTPS URL.** Cheaper to set up but
means a long-lived secret on disk. Only use if option A doesn't fit:

```bash
# on VPS
git clone https://<USERNAME>:<PAT>@github.com/Fiti-git/callora-platform.git /srv/callora/repo
```

The token is stored in `.git/config` — chmod 600 the directory and rotate
the token periodically.

### 3. Populate `/srv/callora/.env`

```bash
# on VPS
cp /srv/callora/repo/.env.production.example /srv/callora/.env
chmod 600 /srv/callora/.env
nano /srv/callora/.env       # fill in real values
```

**Mandatory now (deploy fails without them):**
- `PUBLIC_DOMAIN`, `ACME_EMAIL`, `TENANT_APP_ORIGIN`, `ADMIN_APP_ORIGIN`
- `POSTGRES_PASSWORD`, `DATABASE_URL`
- `NEXTAUTH_SECRET`, `PLATFORM_JWT_SECRET`, `SECRETS_ENCRYPTION_KEY`
- `DNC_HASH_PEPPER`, `INTERNAL_SERVICE_TOKEN` (new with CAL-069)
- `VAPI_WEBHOOK_SECRET`, also before you have a Vapi account: `io` (billing, email, calls) doesn't start without it

Generate the secrets with:
```bash
openssl rand -hex 48      # for NEXTAUTH_SECRET, PLATFORM_JWT_SECRET
openssl rand -base64 32   # for SECRETS_ENCRYPTION_KEY (64 hex characters work too)
openssl rand -hex 32      # for DNC_HASH_PEPPER, INTERNAL_SERVICE_TOKEN and VAPI_WEBHOOK_SECRET: a separate value for each
openssl rand -hex 32      # for COLD_EMAIL_TRACK_SECRET (separate value; or leave it empty until cold email is used)
openssl rand -base64 24   # for POSTGRES_PASSWORD
```

The app refuses to start when `NEXTAUTH_SECRET`, `PLATFORM_JWT_SECRET`, `INTERNAL_SERVICE_TOKEN`, `VAPI_WEBHOOK_SECRET` or a
filled-in `COLD_EMAIL_TRACK_SECRET` is shorter than 32 characters, repeats the same few characters or is still a placeholder, or when the first two are the same
(CAL-058, CAL-242); the container's log names the setting. Check them before the deploy, and empty `COLD_EMAIL_TRACK_SECRET` if it still
holds the template's text. The deploy waits up to three minutes until `edge`, `core` and `io` are
healthy, and fails if one isn't; read the logs on the server then, because GitHub's output is public. A new `NEXTAUTH_SECRET` signs every customer out and ends the unsubscribe links in emails
already sent (and, while the tracking key is empty, their tracking links and reply addresses), so change it before the first
email goes out.

Back up `SECRETS_ENCRYPTION_KEY` and `DNC_HASH_PEPPER` somewhere safe. **Never change `DNC_HASH_PEPPER`**: saved do-not-call
numbers and customers' API keys would stop matching. A weak one is only reported in the log for that reason: replace it only
while no do-not-call number and no API key is saved. To check, run this in the `db` container's `psql`; it only counts. If either
number isn't 0, the pepper stays, weak or not:

```sql
SELECT (SELECT count(*) FROM "DNCEntry") AS do_not_call, (SELECT count(*) FROM "PublicApiKey") AS api_keys;
```

Changing `SECRETS_ENCRYPTION_KEY` makes vendor keys saved in the admin
page unreadable; enter them again after it. The keys of customers' connected calendars and GoHighLevel accounts are encrypted with it too
(CAL-083): after a change, bookings aren't checked against those calendars and nothing goes to GoHighLevel until each customer connects
again; their page asks them to. Keep its backup apart from the database backups. Keys stored before CAL-083 keep working; encrypt them
once, after the deploy, and again after restoring a backup from before it:
`sudo docker exec callora-edge node services/platform-service/dist/seed/encryptTokens.js`. Old backups hold the plain keys until they expire. `INTERNAL_SERVICE_TOKEN` may change with any deploy.

Vendor keys: one saved in the admin page wins over the one in `.env` (`SECRETS_BACKEND` in `.env` is ignored).
**The mail server's settings follow this too (CAL-074):** before the deploy, look at the five SMTP settings in the admin page. Save
all of them there or none, since each one that is missing comes from `.env`. Send a test email after the deploy.
`VAPI_WEBHOOK_SECRET` is read only from `.env`, whatever the admin page says. `NUMBER_PROVISIONING_MODE`
and the spend cap defaults (`DAILY_SPEND_CAP_DEFAULT_CENTS`, `MONTHLY_SPEND_CAP_DEFAULT_CENTS`,
`SPEND_CAP_CALL_TRIGGER_CENTS`) reach no service from either place yet (CAL-199): $150 a day and $1,500 a month apply for Pro,
$100 and $1,000 for the others. Limits stored before CAL-315 stay as they are: at that deploy, set them to -1 (the plan's
standard) on the admin page Spend caps, except those that an operator chose
(`spend_cap_updated` in the audit log).

Never leave a template placeholder in `COLD_EMAIL_TRACK_SECRET`: placeholders are public in the repo, and the value
signs tracking links and reply tokens. Empty is safe (it falls back to `NEXTAUTH_SECRET`).

**Top-ups (CAL-091).** Deploy `io` before the frontend. Stripe's webhook must send the events listed in
`docs/ops/CLIENT_ONBOARDING_CHECKLIST.md`; without `payment_intent.succeeded`, a payment whose answer was lost is credited only when the
customer presses the button again. A refund made in Stripe takes its
part of the credit off, below zero if it has to (CAL-235); Stripe must send `charge.refunded` for that. A dispute or a refund that fails
later only leaves an audit row, and there is no tool yet to give the credit back (a tool must write a positive
`REFUND` row with the payment's id in `ref`, or the next refund takes too little). In Stripe's **test mode**, let a refund fail and check that
`amount_refunded` goes down again: if it doesn't, repeating that refund takes the credit twice. To find paid top-ups without credit, refunds that don't match the
balance, double charges and unfinished attempts, run this in the `io` container. It changes nothing:
`node services/billing-service/dist/scripts/topupReport.js`. Run it once before go-live. An unfinished attempt whose payment has another
amount or currency than we asked for blocks that customer's next top-up and has no tool yet: a developer has to close it. In Stripe's **test mode** try: a double click, a
reload while paying, a card that is declined, a card that asks for confirmation (must be declined), and sending an event again.

**Overdue customers (CAL-125).** When nothing has changed for 14 days on an overdue account, a daily job cancels the Stripe subscription and closes
the account. Each failed payment attempt starts the 14 days again, so in Stripe's settings for failed payments let the attempts end within two weeks,
and leave the subscription overdue after the last one. The audit action `billing.overdue.paid_but_locked_out` means that a customer pays at
Stripe but can't get in: an operator has to look. If Stripe can't be reached, the account stays overdue and the job tries again the next day. In Stripe's **test mode** check once
that an overdue test customer's subscription is cancelled with Callora's comment, that their open invoice is no longer collected
automatically, and that a customer whose payment event was blocked is let in again instead.

**Changing plan (CAL-205).** Customers change plan on Callora's billing page. In Stripe's customer portal settings switch
plan changes **off**, and leave paying, cancelling and changing the card on. Every plan's `stripePriceId` must be the price
Stripe charges: monthly, active and in the same currency, or the plan isn't offered. Try these in Stripe's **test mode**
before go-live, without the `STRIPE_METER_*` prices.

**Leave `STRIPE_METER_*` unset on the live server.** With them, Callora adds charges for use to existing subscriptions
without asking the customer, which D-031 doesn't allow (CAL-273).

The tries:
1. An upgrade: the amount charged is the amount shown, and the plan changes.
2. An upgrade with a card that is declined (`4000 0000 0000 0341`): the plan stays, the invoice is void, and the account
   isn't overdue.
3. A lower plan: nothing is charged, "Keep" undoes it, and with a test clock the lower price starts with the next period.
4. A customer who paid through Checkout still has their card on the subscription after 3 and after the switch, and the next
   invoice is paid.
5. While a lower plan is scheduled: cancel in the portal, and delete the organisation. Stripe doesn't document either.

**US dollars only (D-027).** Give every plan and metered price in Stripe an amount in US dollars and in no other currency. In the
live account's settings, also switch Adaptive Pricing off: Callora does so for its own payment pages, but not for payment links made
by hand.

**Done in Stripe's sandbox on 2026-12-28**, with events in the account's own newest version (`2026-12-16.endive`), all accepted:
- 1 and 2, also with a metered price: the amount shown is the amount charged. Recorded usage isn't billed by an upgrade, nor lost
  when it is declined; it stays for the next invoice (CAL-209).
- 3, with a test clock. 4 for a card saved only on the subscription, as Checkout does.
- 5: cancelling at once works, and so does cancelling in the portal, which also drops the scheduled lower plan.
- A failed renewal makes the account overdue. After 14 days the subscription is cancelled with Callora's comment, and Stripe stops
  collecting the open invoice a few moments later. A customer who has paid is let in again instead.
- Top-up: paid once when sent twice, a refund in two parts, and a refund that fails later (recorded for an operator).

- Checkout in a browser: the account is active at once, on the plan paid for, with the card saved on the subscription.

- A card that needs 3-D Secure: Checkout asks for the confirmation and works. An upgrade with a card that wants one every time is
  refused with an explanation, and the plan stays.
- A visitor from Canada is charged US dollars, without conversion (D-027).

**Still to try there:** a real webhook endpoint.

**Vapi's webhook (CAL-088).** Without this no call results and no spoken opt-outs arrive, so set it up before the first
real call. In the Vapi dashboard:
1. Create a custom credential of the type HMAC: SHA-256, hex, the secret from `VAPI_WEBHOOK_SECRET`, signature header
   `x-vapi-signature`, payload format `{body}` (no timestamp).
2. Set the **account-wide** server URL to `https://<PUBLIC_DOMAIN>/api/vapi/webhook` with that credential. Vapi doesn't sign
   for an address given with a single call, and one set on a phone number replaces the account's.
3. Switch retries on (`backoffPlan`: exponential, 5 retries, none for 400 and 401). Vapi sends a report only once
   otherwise, and one that arrives while we restart is lost.
4. Make one test call to your own phone and say "stop calling me". The call must end, and the number must be on the
   do-not-call list.
   In a second call ask for a manager: the AI must promise a call back, and the Tasks page must show it. Ask "Am I
   talking to a real person?" as well: it must say that it is an AI (CAL-309).
   In the Vapi dashboard the call must have no recording and no packet capture (CAL-283, CAL-288).

**Optional now (features short-circuit gracefully without them):** Stripe,
Vapi (but see `VAPI_WEBHOOK_SECRET` above), Gemini, Google Maps, Resend, GHL, calendar OAuth — fill in as you
acquire each vendor account.

### 4. GitHub repo secrets

Add these in **Settings → Secrets and variables → Actions** on the GitHub
repo (Repository secrets, not Environment secrets):

| Name           | Value                                      |
|----------------|--------------------------------------------|
| `VPS_HOST`     | the server's address                       |
| `VPS_USER`     | the login name on the server               |
| `VPS_SSH_PORT` | `22` (omit if 22)                          |
| `VPS_SSH_KEY`  | A private SSH key whose public half is in `~/.ssh/authorized_keys` on the VPS — paste the full PEM content (`-----BEGIN OPENSSH PRIVATE KEY-----` ... `-----END OPENSSH PRIVATE KEY-----`). NOT the deploy key from step 2 — a separate key dedicated to GitHub Actions.|

To create the GitHub-Actions-specific SSH key:
```bash
# on YOUR LOCAL MACHINE (not the VPS)
ssh-keygen -t ed25519 -f ./gh-actions-callora -N "" -C "github-actions-callora"

# Print the public key and append it to the VPS's authorized_keys
cat gh-actions-callora.pub
ssh <VPS_USER>@<VPS_HOST> 'cat >> ~/.ssh/authorized_keys' < gh-actions-callora.pub

# Print the PRIVATE key — copy the whole thing including BEGIN/END lines
cat gh-actions-callora

# Then DELETE the local copy
rm gh-actions-callora gh-actions-callora.pub
```

Paste the private-key content as the `VPS_SSH_KEY` secret in GitHub.

### 5. DNS

Point the domain at the VPS. On Cloudflare or whatever DNS host:

| Type | Name        | Value             | Proxy |
|------|-------------|-------------------|-------|
| `A`  | `coldcalling` (under `redotglobal.agency`) | `<VPS_HOST>` | DNS only (grey cloud) — Caddy needs port 80/443 reachable for ACME |

If DNS is already pointing here (it was when we tested), skip this step.

### 6. First deploy

Trigger the workflow manually from the GitHub Actions tab (Deploy → Run
workflow → branch: main). A push to `main` deploys nothing (D-001).

Watch the **build-and-push** job (4 parallel matrix entries: edge / core /
io / frontend) and then the **deploy** job. The deploy job will:

1. SSH to VPS
2. Pull the 4 GHCR images by short-SHA tag
3. Retag locally to `callora/<svc>:latest`
4. Run `prisma migrate deploy` against the live DB
5. `docker compose up -d --remove-orphans` with the compact + prod compose files
6. Wait until `edge`, `core` and `io` are healthy, twice in a row
7. Prune dangling images

First deploy is slower (~6–8 min: cold caches, full build). Subsequent
deploys with cached layers run in 2–3 min.

### 7. Verify

From your laptop:

```bash
curl -i https://coldcalling.redotglobal.agency/api/status     # JSON status
curl -i https://coldcalling.redotglobal.agency/               # frontend HTML
```

Caddy's auto-TLS may take ~30s on the first hit while it negotiates with
Let's Encrypt. Subsequent requests are instant.

---

## Day-to-day

### Re-deploy

Actions tab → Deploy → Run workflow. A push to `main` deploys nothing (D-001).

### Check status on VPS

```bash
ssh <VPS_USER>@<VPS_HOST>
cd /srv/callora/repo
docker compose -f docker-compose.compact.yml -f docker-compose.prod.yml ps
docker compose -f docker-compose.compact.yml -f docker-compose.prod.yml logs --tail=80 -f
```

### Roll back

The deploy workflow tags every push as `<short-sha>` AND `latest`. To roll
back to a previous SHA, run the workflow manually with the `ref` input set
to the older commit SHA. The build will be a cache hit (it's already in
GHCR) so the rollback completes in ~30s.

**Not to a version from before CAL-083** once a customer has connected a calendar or GoHighLevel: from that deploy on, their keys are saved
encrypted. An older version can't read them, and those customers would have to connect again, also after going forward.

**To a version from before CAL-315:** it reads the stored limit -1 as it is and stops all calls and AI. First run in the database:
`UPDATE "SpendCap" SET "dailyCapCents" = 10000 WHERE "dailyCapCents" < 0; UPDATE "SpendCap" SET "monthlyCapCents" = 100000 WHERE "monthlyCapCents" < 0;`

### Rotate Postgres password

```bash
# on VPS
docker compose -f docker-compose.compact.yml -f docker-compose.prod.yml exec db \
  psql -U callora -c "ALTER USER callora WITH PASSWORD 'NEW';"

# update /srv/callora/.env: POSTGRES_PASSWORD + DATABASE_URL
# then bounce the stack:
docker compose -f docker-compose.compact.yml -f docker-compose.prod.yml up -d
```

### Backup database

The Wave O1 backup script is at `scripts/backup/pg_backup.sh`. Wire it into
crontab on the VPS (e.g. daily at 03:00):

```bash
crontab -e
# add:
0 3 * * * /srv/callora/repo/scripts/backup/pg_backup.sh >> /srv/callora/logs/backup.log 2>&1
```

---

## Troubleshooting

**Workflow fails at "Set up SSH":** the `VPS_SSH_KEY` secret is malformed
(line endings or partial paste). Re-paste the entire `BEGIN`/`END` block.

**Workflow fails at "Roll the stack" with "Permission denied (publickey)":**
the public half of `VPS_SSH_KEY` isn't in `~/.ssh/authorized_keys` on the VPS.

**SSH succeeds but "ERR: $REPO_DIR is not a git clone":** step 2 wasn't done.
SSH to VPS and `git clone` the repo to `/srv/callora/repo`.

**The deploy says that the migration failed:** GitHub shows no details, because its output is public.
Read them on the server, in `~/callora-migrate.log` of the deploy user.
If the containers could not be started, the details are in `~/callora-up.log`.

**"a value in .env contains a dollar sign":** Docker reads `$` as the start of another setting's name, so
part of the value would be lost. Put that value in single quotes in `/srv/callora/.env`.

**Migration fails with "P3009 — failed migrations found":** prior migration
left the DB in a weird state. SSH to VPS and inspect with
`docker compose ... exec db psql -U callora -c "SELECT * FROM \"_prisma_migrations\" WHERE finished_at IS NULL;"` —
manually clean up or roll back the bad row before re-deploying.

**Caddy can't get TLS cert:** check DNS resolves to the VPS and ports 80/443
are reachable from outside (UFW allows them, but check provider firewalls
e.g. AWS Security Group). `docker compose logs caddy --tail=50` shows the
ACME error.

**Disk full:** `ncdu /var/lib/docker` to find the culprit. Most likely
old image layers — `docker image prune -af` reclaims them. Also check
`/srv/callora/logs/`. Long-term fix: bump the EBS volume.

**Out of memory:** `free -h` shows swap usage. If swap is full too, scale up.
Short-term mitigation: drop `WORKER_CONCURRENCY` to 1 and bounce.

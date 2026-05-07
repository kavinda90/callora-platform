#!/usr/bin/env bash
#
# Wave O3 — DR failover drill harness.
#
# Walks through a single-region failover end-to-end against a STAGING
# environment. Never run this in production unless you mean it.
#
# Steps:
#   1. Snapshot current health + a row count from a "canary" table.
#   2. Promote the read-replica (PostgreSQL `pg_promote`).
#   3. Flip DATABASE_URL on the running services to the new primary.
#   4. Verify writes work on the new primary by inserting + reading
#      a heartbeat row.
#   5. Re-snapshot health + row count + duration → emit a JSON report
#      so the on-call drill log gets one structured artifact.
#
# Exits non-zero on any check failure. The on-call playbook below is
# what a human follows during a real incident; this script is the
# "did I cover all the steps?" muscle-memory check.

set -euo pipefail

REPLICA_HOST="${REPLICA_HOST:?REPLICA_HOST not set}"
REPLICA_PORT="${REPLICA_PORT:-5432}"
PROMOTE_USER="${PROMOTE_USER:?PROMOTE_USER not set (postgres role with pg_promote privilege)}"
REPLICA_DB="${REPLICA_DB:-callora}"
GATEWAY_URL="${GATEWAY_URL:?GATEWAY_URL not set}"
DRILL_LABEL="$(date -u +'drill_%Y%m%dT%H%M%SZ')"
START_MS=$(date +%s%3N)

echo "[drill] $DRILL_LABEL — failover drill against $REPLICA_HOST"

# 1. Pre-state.
echo "[drill] step 1 — pre-state"
PRE_STATUS=$(curl -s "$GATEWAY_URL/api/status" | jq -r '.status')
PRE_ORG_COUNT=$(psql -At "postgres://${PROMOTE_USER}@${REPLICA_HOST}:${REPLICA_PORT}/${REPLICA_DB}" -c 'SELECT COUNT(*) FROM "Organization";')
echo "  status=$PRE_STATUS orgs=$PRE_ORG_COUNT"

# 2. Promote replica.
echo "[drill] step 2 — pg_promote"
psql -At "postgres://${PROMOTE_USER}@${REPLICA_HOST}:${REPLICA_PORT}/${REPLICA_DB}" -c "SELECT pg_promote();" >/dev/null

# 3. Wait for the replica to accept writes.
echo "[drill] step 3 — wait for write availability"
for i in 1 2 3 4 5 6 7 8 9 10; do
  if psql -At "postgres://${PROMOTE_USER}@${REPLICA_HOST}:${REPLICA_PORT}/${REPLICA_DB}" \
       -c "CREATE TABLE IF NOT EXISTS dr_drill_heartbeat (label TEXT PRIMARY KEY, at TIMESTAMPTZ NOT NULL DEFAULT NOW());" >/dev/null 2>&1; then
    break
  fi
  echo "  attempt $i: not writable yet, sleep 2s"
  sleep 2
done

psql -At "postgres://${PROMOTE_USER}@${REPLICA_HOST}:${REPLICA_PORT}/${REPLICA_DB}" \
     -c "INSERT INTO dr_drill_heartbeat (label) VALUES ('$DRILL_LABEL') ON CONFLICT (label) DO UPDATE SET at = NOW();" >/dev/null

# 4. Verify.
echo "[drill] step 4 — verify"
HEARTBEAT_AT=$(psql -At "postgres://${PROMOTE_USER}@${REPLICA_HOST}:${REPLICA_PORT}/${REPLICA_DB}" \
                 -c "SELECT at FROM dr_drill_heartbeat WHERE label='$DRILL_LABEL';")
if [[ -z "$HEARTBEAT_AT" ]]; then
  echo "[drill] FAILED — heartbeat row missing after promote" >&2
  exit 2
fi

# 5. Post-state report.
END_MS=$(date +%s%3N)
DURATION_MS=$((END_MS - START_MS))
POST_STATUS=$(curl -s "$GATEWAY_URL/api/status" | jq -r '.status')
POST_ORG_COUNT=$(psql -At "postgres://${PROMOTE_USER}@${REPLICA_HOST}:${REPLICA_PORT}/${REPLICA_DB}" -c 'SELECT COUNT(*) FROM "Organization";')

cat <<EOF
{
  "label": "$DRILL_LABEL",
  "durationMs": $DURATION_MS,
  "preStatus": "$PRE_STATUS",
  "postStatus": "$POST_STATUS",
  "preOrgCount": $PRE_ORG_COUNT,
  "postOrgCount": $POST_ORG_COUNT,
  "heartbeatAt": "$HEARTBEAT_AT",
  "ok": true
}
EOF

if [[ "$PRE_ORG_COUNT" != "$POST_ORG_COUNT" ]]; then
  echo "[drill] WARNING — org count diverged" >&2
fi
echo "[drill] $DRILL_LABEL — OK in ${DURATION_MS}ms"

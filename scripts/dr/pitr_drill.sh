#!/usr/bin/env bash
#
# Wave O4 — PITR drill harness.
#
# End-to-end test: writes a heartbeat row to the source DB, captures
# the timestamp, runs pg_pitr_restore.sh against a throwaway PGDATA
# targeting that timestamp, and verifies the heartbeat is present.
#
# Run monthly against staging. A drill that hasn't run in > 60 days
# counts as a P3 ops incident.
#
# Required env:
#   SOURCE_DATABASE_URL          (where to write the heartbeat)
#   PGDATA                       (throwaway dir, MUST be empty/absent)
#   BASE_BACKUP_S3
#   WAL_ARCHIVE_S3_BUCKET

set -euo pipefail

: "${SOURCE_DATABASE_URL:?required}"
: "${PGDATA:?required}"
: "${BASE_BACKUP_S3:?required}"
: "${WAL_ARCHIVE_S3_BUCKET:?required}"

REPORT="${REPORT:-/tmp/pitr_drill_$(date -u +%Y%m%dT%H%M%SZ).json}"
DRILL_ID="drill_$(date -u +%s)_$$"

echo "[drill] starting ${DRILL_ID} → report ${REPORT}"

# 1. Write heartbeat row + capture commit time.
psql "${SOURCE_DATABASE_URL}" <<EOF >/dev/null
CREATE TABLE IF NOT EXISTS dr_heartbeat (
  id TEXT PRIMARY KEY,
  written_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
INSERT INTO dr_heartbeat(id) VALUES ('${DRILL_ID}');
EOF
WRITTEN_AT=$(psql "${SOURCE_DATABASE_URL}" -tAc \
  "SELECT written_at AT TIME ZONE 'UTC' FROM dr_heartbeat WHERE id = '${DRILL_ID}';")
echo "[drill] heartbeat ${DRILL_ID} written at ${WRITTEN_AT}"

# 2. Force a WAL switch so the segment containing the heartbeat archives ASAP.
psql "${SOURCE_DATABASE_URL}" -c "SELECT pg_switch_wal();" >/dev/null

# 3. Wait up to 90s for that segment to land in S3.
for i in $(seq 1 18); do
  sleep 5
  if aws s3 ls "s3://${WAL_ARCHIVE_S3_BUCKET}/${WAL_ARCHIVE_S3_PREFIX:-wal/}" \
       | grep -q "$(date -u +%Y-%m-%d)"; then
    break
  fi
done

# 4. Restore to a target time 5s after the heartbeat (gives WAL room).
TARGET_TIME=$(date -u -d "${WRITTEN_AT} +5 seconds" '+%Y-%m-%d %H:%M:%S UTC')
START_EPOCH=$(date -u +%s)
TARGET_TIME="${TARGET_TIME}" \
  PGDATA="${PGDATA}" \
  BASE_BACKUP_S3="${BASE_BACKUP_S3}" \
  WAL_ARCHIVE_S3_BUCKET="${WAL_ARCHIVE_S3_BUCKET}" \
  /opt/callora/scripts/backup/pg_pitr_restore.sh
END_EPOCH=$(date -u +%s)
RTO=$((END_EPOCH - START_EPOCH))

# 5. Verify heartbeat is present in the recovered DB.
PRESENT=$(psql -p 5500 -tAc \
  "SELECT count(*) FROM dr_heartbeat WHERE id = '${DRILL_ID}';" callora_recovered)

if [[ "${PRESENT}" != "1" ]]; then
  cat > "${REPORT}" <<JSON
{"drillId":"${DRILL_ID}","ok":false,"reason":"heartbeat not present after recovery","rtoSeconds":${RTO}}
JSON
  echo "[drill] FAIL — heartbeat missing"
  pg_ctl -D "${PGDATA}" stop -m fast || true
  exit 1
fi

cat > "${REPORT}" <<JSON
{"drillId":"${DRILL_ID}","ok":true,"writtenAt":"${WRITTEN_AT}","targetTime":"${TARGET_TIME}","rtoSeconds":${RTO}}
JSON

pg_ctl -D "${PGDATA}" stop -m fast
echo "[drill] OK — heartbeat recovered, RTO=${RTO}s, report=${REPORT}"

#!/usr/bin/env bash
#
# Wave O4 — Point-in-time recovery harness.
#
# Restores a base backup + replays WAL up to TARGET_TIME.
#
# Usage:
#   TARGET_TIME='2026-05-04 14:32:00 UTC' \
#   PGDATA=/var/lib/postgresql/recovery \
#   BASE_BACKUP_S3=s3://callora-prod-backups/pg/callora_20260504T020000Z_db1.dump \
#   WAL_ARCHIVE_S3_BUCKET=callora-prod-wal \
#     ./pg_pitr_restore.sh
#
# This script is INTENTIONALLY destructive to ${PGDATA}. Run it on a
# fresh recovery host, never against a live primary.

set -euo pipefail

TARGET_TIME="${TARGET_TIME:?TARGET_TIME required (e.g. '2026-05-04 14:32:00 UTC')}"
PGDATA="${PGDATA:?PGDATA required}"
BASE_BACKUP_S3="${BASE_BACKUP_S3:?BASE_BACKUP_S3 required}"
WAL_ARCHIVE_S3_BUCKET="${WAL_ARCHIVE_S3_BUCKET:?WAL_ARCHIVE_S3_BUCKET required}"
RESTORE_CMD_PATH="${RESTORE_CMD_PATH:-/opt/callora/scripts/backup/pg_wal_restore.sh}"

echo "[pitr] target time: ${TARGET_TIME}"
echo "[pitr] PGDATA: ${PGDATA}"
echo "[pitr] base backup: ${BASE_BACKUP_S3}"

if [[ -d "${PGDATA}" && -n "$(ls -A "${PGDATA}" 2>/dev/null)" ]]; then
  echo "[pitr] PGDATA is not empty. Refusing to overwrite. Move it aside first." >&2
  exit 1
fi
mkdir -p "${PGDATA}"
chmod 700 "${PGDATA}"

# 1. Pull the base backup.
TMP_DUMP="$(mktemp)"
trap 'rm -f "${TMP_DUMP}"' EXIT
echo "[pitr] downloading base backup…"
aws s3 cp --only-show-errors "${BASE_BACKUP_S3}" "${TMP_DUMP}"

if [[ "${BASE_BACKUP_S3}" == *.gpg ]]; then
  if [[ -z "${BACKUP_ENCRYPT_PASSPHRASE:-}" ]]; then
    echo "[pitr] base is .gpg but BACKUP_ENCRYPT_PASSPHRASE not set" >&2
    exit 1
  fi
  TMP_PLAIN="$(mktemp)"
  gpg --batch --yes --passphrase "${BACKUP_ENCRYPT_PASSPHRASE}" -o "${TMP_PLAIN}" -d "${TMP_DUMP}"
  mv "${TMP_PLAIN}" "${TMP_DUMP}"
fi

# 2. Initialize the cluster and restore the dump.
echo "[pitr] initdb…"
initdb -D "${PGDATA}" --no-locale --encoding=UTF8 >/dev/null

echo "[pitr] starting temp postgres for pg_restore…"
pg_ctl -D "${PGDATA}" -l "${PGDATA}/init.log" -o "-p 5499" start
sleep 2
createdb -p 5499 callora_recovered
pg_restore --no-owner --no-privileges --jobs=4 \
  -d "postgres://postgres@localhost:5499/callora_recovered" "${TMP_DUMP}"
pg_ctl -D "${PGDATA}" stop -m fast

# 3. Wire restore_command + recovery_target_time, mark for recovery.
cat >> "${PGDATA}/postgresql.auto.conf" <<EOF
restore_command = '${RESTORE_CMD_PATH} %f %p'
recovery_target_time = '${TARGET_TIME}'
recovery_target_action = 'promote'
EOF
touch "${PGDATA}/recovery.signal"

# 4. Start in recovery mode. Postgres replays WAL via restore_command
#    until TARGET_TIME, then promotes.
echo "[pitr] starting postgres in recovery mode…"
pg_ctl -D "${PGDATA}" -l "${PGDATA}/recovery.log" -o "-p 5500" start

# 5. Wait until promotion completes.
for i in $(seq 1 120); do
  if psql -p 5500 -tAc "SELECT NOT pg_is_in_recovery()" callora_recovered 2>/dev/null | grep -q 't'; then
    echo "[pitr] recovery complete + promoted at attempt ${i}"
    psql -p 5500 -c "SELECT pg_last_wal_replay_lsn(), now() AS clock_time;" callora_recovered
    exit 0
  fi
  sleep 5
done

echo "[pitr] timed out waiting for promotion. Inspect ${PGDATA}/recovery.log" >&2
exit 1

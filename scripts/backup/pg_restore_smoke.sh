#!/usr/bin/env bash
#
# Wave O1 — restore-into-throwaway-DB smoke test.
#
# Pulls the most recent backup, restores it into a temporary database,
# runs a handful of sanity queries, then drops the temp DB. Run weekly
# from cron — a backup you've never restored is a wish, not a backup.
#
# Required env:
#   DATABASE_URL              (admin connection — must allow CREATEDB)
#   BACKUP_DIR                (where pg_backup.sh wrote dumps)
#
# Optional:
#   BACKUP_ENCRYPT_PASSPHRASE (decrypt .gpg backups before restore)
#   SMOKE_DB_NAME             (default: callora_restore_smoke)
#
# Exits non-zero on any failure → wire to your alerting (Sentry cron
# monitor, Pagerduty heartbeat, etc.).

set -euo pipefail

if [[ -z "${DATABASE_URL:-}" ]]; then
  echo "[restore_smoke] DATABASE_URL not set" >&2
  exit 1
fi
BACKUP_DIR="${BACKUP_DIR:-/var/backups/callora}"
SMOKE_DB="${SMOKE_DB_NAME:-callora_restore_smoke}"

LATEST=$(ls -1t "${BACKUP_DIR}"/callora_*.dump* 2>/dev/null | head -n1 || true)
if [[ -z "${LATEST}" ]]; then
  echo "[restore_smoke] no backups found in ${BACKUP_DIR}" >&2
  exit 1
fi
echo "[restore_smoke] latest backup: ${LATEST}"

WORK_DIR=$(mktemp -d)
trap 'rm -rf "${WORK_DIR}"' EXIT

DUMP_FILE="${LATEST}"
if [[ "${LATEST}" == *.gpg ]]; then
  if [[ -z "${BACKUP_ENCRYPT_PASSPHRASE:-}" ]]; then
    echo "[restore_smoke] backup is encrypted but BACKUP_ENCRYPT_PASSPHRASE not set" >&2
    exit 1
  fi
  DUMP_FILE="${WORK_DIR}/$(basename "${LATEST}" .gpg)"
  gpg --batch --yes --passphrase "${BACKUP_ENCRYPT_PASSPHRASE}" \
      -o "${DUMP_FILE}" -d "${LATEST}"
  echo "[restore_smoke] decrypted to ${DUMP_FILE}"
fi

# Drop + recreate the smoke DB on the same server. Use psql from
# DATABASE_URL admin role.
ADMIN_BASE_URL="${DATABASE_URL%/*}"
echo "[restore_smoke] (re)creating ${SMOKE_DB}"
psql "${DATABASE_URL}" -c "DROP DATABASE IF EXISTS ${SMOKE_DB};" >/dev/null
psql "${DATABASE_URL}" -c "CREATE DATABASE ${SMOKE_DB};" >/dev/null

SMOKE_URL="${ADMIN_BASE_URL}/${SMOKE_DB}"

echo "[restore_smoke] restoring…"
pg_restore --no-owner --no-privileges --jobs=2 -d "${SMOKE_URL}" "${DUMP_FILE}"

# Sanity queries — every Callora deployment has these tables.
echo "[restore_smoke] sanity checks…"
ROW_ORG=$(psql -At "${SMOKE_URL}" -c 'SELECT COUNT(*) FROM "Organization";')
ROW_USER=$(psql -At "${SMOKE_URL}" -c 'SELECT COUNT(*) FROM "User";')
ROW_LEAD=$(psql -At "${SMOKE_URL}" -c 'SELECT COUNT(*) FROM "Lead";')
ROW_CALL=$(psql -At "${SMOKE_URL}" -c 'SELECT COUNT(*) FROM "CallLog";')
echo "  Organization: ${ROW_ORG}"
echo "  User:         ${ROW_USER}"
echo "  Lead:         ${ROW_LEAD}"
echo "  CallLog:      ${ROW_CALL}"

if [[ "${ROW_ORG}" -lt 1 ]]; then
  echo "[restore_smoke] FAILED — restored DB has no Organization rows" >&2
  psql "${DATABASE_URL}" -c "DROP DATABASE ${SMOKE_DB};" >/dev/null || true
  exit 2
fi

echo "[restore_smoke] dropping ${SMOKE_DB}"
psql "${DATABASE_URL}" -c "DROP DATABASE ${SMOKE_DB};" >/dev/null

echo "[restore_smoke] OK"

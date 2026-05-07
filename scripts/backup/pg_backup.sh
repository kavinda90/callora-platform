#!/usr/bin/env bash
#
# Wave O1 — Postgres logical backup script.
#
# Produces a compressed pg_dump in the configured directory + uploads
# to S3 if BACKUP_S3_BUCKET is set. Filenames embed UTC timestamp so
# multiple runs/day don't collide.
#
# Required env:
#   DATABASE_URL              (postgres://user:pass@host:port/db)
#
# Optional env:
#   BACKUP_DIR                (default: /var/backups/callora)
#   BACKUP_RETENTION_DAYS     (default: 14 — local pruning)
#   BACKUP_S3_BUCKET          (uploads via aws s3 cp when set)
#   BACKUP_S3_PREFIX          (default: pg/)
#   BACKUP_ENCRYPT_PASSPHRASE (gpg symmetric encrypt when set)
#
# Exit codes:
#   0 = backup written + uploaded ok
#   1 = pg_dump failed
#   2 = encryption failed
#   3 = upload failed (local copy still present)

set -euo pipefail

if [[ -z "${DATABASE_URL:-}" ]]; then
  echo "[pg_backup] DATABASE_URL not set" >&2
  exit 1
fi

BACKUP_DIR="${BACKUP_DIR:-/var/backups/callora}"
BACKUP_RETENTION_DAYS="${BACKUP_RETENTION_DAYS:-14}"
S3_PREFIX="${BACKUP_S3_PREFIX:-pg/}"

mkdir -p "${BACKUP_DIR}"
TS=$(date -u +'%Y%m%dT%H%M%SZ')
HOST=$(hostname -s)
BASENAME="callora_${TS}_${HOST}.dump"
DUMP_PATH="${BACKUP_DIR}/${BASENAME}"

echo "[pg_backup] starting → ${DUMP_PATH}"
# -Fc = custom format (compressed, restorable with pg_restore)
# --no-owner / --no-privileges = restore portable across owners
if ! pg_dump --format=custom --no-owner --no-privileges --compress=9 \
       --file="${DUMP_PATH}" "${DATABASE_URL}"; then
  echo "[pg_backup] pg_dump failed" >&2
  exit 1
fi

SIZE=$(du -h "${DUMP_PATH}" | cut -f1)
echo "[pg_backup] wrote ${SIZE}"

# Optional encryption.
if [[ -n "${BACKUP_ENCRYPT_PASSPHRASE:-}" ]]; then
  echo "[pg_backup] encrypting with gpg…"
  if ! gpg --batch --yes --passphrase "${BACKUP_ENCRYPT_PASSPHRASE}" \
         --symmetric --cipher-algo AES256 -o "${DUMP_PATH}.gpg" "${DUMP_PATH}"; then
    echo "[pg_backup] gpg failed" >&2
    exit 2
  fi
  shred -uz "${DUMP_PATH}" 2>/dev/null || rm -f "${DUMP_PATH}"
  DUMP_PATH="${DUMP_PATH}.gpg"
fi

# Optional S3 upload.
if [[ -n "${BACKUP_S3_BUCKET:-}" ]]; then
  if command -v aws >/dev/null 2>&1; then
    if ! aws s3 cp "${DUMP_PATH}" "s3://${BACKUP_S3_BUCKET}/${S3_PREFIX}$(basename "${DUMP_PATH}")"; then
      echo "[pg_backup] s3 upload failed" >&2
      exit 3
    fi
    echo "[pg_backup] uploaded to s3://${BACKUP_S3_BUCKET}/${S3_PREFIX}"
  else
    echo "[pg_backup] aws CLI not installed; skipping S3 upload" >&2
  fi
fi

# Local pruning.
echo "[pg_backup] pruning local backups older than ${BACKUP_RETENTION_DAYS}d"
find "${BACKUP_DIR}" -type f -name 'callora_*.dump*' -mtime +"${BACKUP_RETENTION_DAYS}" -delete

echo "[pg_backup] done"

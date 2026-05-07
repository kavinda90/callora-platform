#!/usr/bin/env bash
#
# Wave O4 — Postgres WAL archive_command.
#
# Postgres invokes this from postgresql.conf as:
#   archive_command = '/opt/callora/scripts/backup/pg_wal_archive.sh %p %f'
#
# %p = absolute path to the WAL segment Postgres wants archived
# %f = filename of the segment (e.g. 000000010000000000000042)
#
# Contract Postgres expects: exit 0 ONLY when the segment is durably
# stored remotely. Any non-zero exit makes Postgres retry forever
# (which is what we want — never lose a segment).
#
# Required env (set in the postgres user's environment):
#   WAL_ARCHIVE_S3_BUCKET     (e.g. callora-prod-wal)
#   WAL_ARCHIVE_S3_PREFIX     (default: wal/)
#
# Optional env:
#   WAL_ARCHIVE_ENCRYPT_PASSPHRASE   (gpg symmetric AES-256)
#   AWS_PROFILE / AWS_REGION         (standard aws CLI knobs)

set -euo pipefail

WAL_PATH="${1:?WAL path missing}"
WAL_NAME="${2:?WAL name missing}"

if [[ -z "${WAL_ARCHIVE_S3_BUCKET:-}" ]]; then
  echo "[wal_archive] WAL_ARCHIVE_S3_BUCKET not set" >&2
  exit 1
fi

S3_PREFIX="${WAL_ARCHIVE_S3_PREFIX:-wal/}"
S3_KEY="s3://${WAL_ARCHIVE_S3_BUCKET}/${S3_PREFIX}${WAL_NAME}"

# Skip if already archived (Postgres can re-invoke after a crash).
if aws s3 ls "${S3_KEY}" >/dev/null 2>&1; then
  echo "[wal_archive] ${WAL_NAME} already in s3, no-op"
  exit 0
fi

UPLOAD_PATH="${WAL_PATH}"
TMP_ENC=""

if [[ -n "${WAL_ARCHIVE_ENCRYPT_PASSPHRASE:-}" ]]; then
  TMP_ENC="$(mktemp)"
  trap 'rm -f "${TMP_ENC}"' EXIT
  if ! gpg --batch --yes --passphrase "${WAL_ARCHIVE_ENCRYPT_PASSPHRASE}" \
         --symmetric --cipher-algo AES256 -o "${TMP_ENC}" "${WAL_PATH}"; then
    echo "[wal_archive] gpg failed for ${WAL_NAME}" >&2
    exit 2
  fi
  UPLOAD_PATH="${TMP_ENC}"
  S3_KEY="${S3_KEY}.gpg"
fi

# --only-show-errors keeps logs clean; failure is non-zero exit which Postgres retries.
if ! aws s3 cp --only-show-errors "${UPLOAD_PATH}" "${S3_KEY}"; then
  echo "[wal_archive] s3 upload failed for ${WAL_NAME}" >&2
  exit 3
fi

echo "[wal_archive] archived ${WAL_NAME}"

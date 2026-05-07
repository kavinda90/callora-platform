#!/usr/bin/env bash
#
# Wave O4 — Postgres restore_command (counterpart to pg_wal_archive.sh).
#
# Postgres invokes this during recovery from recovery.conf or
# postgresql.auto.conf as:
#   restore_command = '/opt/callora/scripts/backup/pg_wal_restore.sh %f %p'
#
# %f = WAL filename Postgres needs
# %p = absolute path Postgres wants the file delivered to
#
# Exit 0 on success, non-zero when the segment isn't available
# (Postgres treats non-zero as "end of archive" and proceeds).

set -euo pipefail

WAL_NAME="${1:?WAL name missing}"
DEST_PATH="${2:?Dest path missing}"

if [[ -z "${WAL_ARCHIVE_S3_BUCKET:-}" ]]; then
  echo "[wal_restore] WAL_ARCHIVE_S3_BUCKET not set" >&2
  exit 1
fi

S3_PREFIX="${WAL_ARCHIVE_S3_PREFIX:-wal/}"
BASE_KEY="s3://${WAL_ARCHIVE_S3_BUCKET}/${S3_PREFIX}${WAL_NAME}"

if [[ -n "${WAL_ARCHIVE_ENCRYPT_PASSPHRASE:-}" ]]; then
  TMP_ENC="$(mktemp)"
  trap 'rm -f "${TMP_ENC}"' EXIT
  if ! aws s3 cp --only-show-errors "${BASE_KEY}.gpg" "${TMP_ENC}" 2>/dev/null; then
    exit 1
  fi
  if ! gpg --batch --yes --passphrase "${WAL_ARCHIVE_ENCRYPT_PASSPHRASE}" \
         -o "${DEST_PATH}" -d "${TMP_ENC}"; then
    echo "[wal_restore] gpg decrypt failed for ${WAL_NAME}" >&2
    exit 2
  fi
else
  if ! aws s3 cp --only-show-errors "${BASE_KEY}" "${DEST_PATH}" 2>/dev/null; then
    exit 1
  fi
fi

exit 0

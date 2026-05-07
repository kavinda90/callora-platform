#!/usr/bin/env bash
#
# Wave O4 — WAL archive health check.
#
# Verifies:
#   1. Postgres reports archiver alive + zero failed_count growth
#   2. Latest archived segment in S3 is < ARCHIVE_MAX_LAG_SECONDS old
#
# Wire to a Sentry cron monitor or PagerDuty heartbeat at */5 * * * *.
# Exits non-zero on failure so the monitor catches missed pings.
#
# Required env: DATABASE_URL, WAL_ARCHIVE_S3_BUCKET
# Optional env: ARCHIVE_MAX_LAG_SECONDS (default 600 = 10 min)

set -euo pipefail

: "${DATABASE_URL:?required}"
: "${WAL_ARCHIVE_S3_BUCKET:?required}"
MAX_LAG="${ARCHIVE_MAX_LAG_SECONDS:-600}"
S3_PREFIX="${WAL_ARCHIVE_S3_PREFIX:-wal/}"

# 1. Postgres archiver self-report.
read -r ARCHIVED FAILED LAST_ARCHIVED LAST_FAILED <<<"$(
  psql "${DATABASE_URL}" -tAF' ' -c \
    "SELECT archived_count, failed_count,
            COALESCE(EXTRACT(EPOCH FROM (now() - last_archived_time))::int, 999999),
            COALESCE(EXTRACT(EPOCH FROM (now() - last_failed_time))::int, 999999)
     FROM pg_stat_archiver;"
)"

echo "[wal_health] archived=${ARCHIVED} failed=${FAILED} last_archived_age=${LAST_ARCHIVED}s last_failed_age=${LAST_FAILED}s"

if [[ "${LAST_ARCHIVED}" -gt "${MAX_LAG}" ]]; then
  echo "[wal_health] FAIL: last archive ${LAST_ARCHIVED}s ago > threshold ${MAX_LAG}s" >&2
  exit 1
fi

if [[ "${LAST_FAILED}" -lt 60 ]]; then
  echo "[wal_health] FAIL: archive failure within last 60s" >&2
  exit 2
fi

# 2. Verify the segment actually landed in S3.
LATEST=$(aws s3 ls "s3://${WAL_ARCHIVE_S3_BUCKET}/${S3_PREFIX}" \
  | sort | tail -1 | awk '{print $1" "$2}')
if [[ -z "${LATEST}" ]]; then
  echo "[wal_health] FAIL: no objects under s3://${WAL_ARCHIVE_S3_BUCKET}/${S3_PREFIX}" >&2
  exit 3
fi
LATEST_EPOCH=$(date -u -d "${LATEST}" +%s 2>/dev/null || echo 0)
NOW_EPOCH=$(date -u +%s)
S3_AGE=$((NOW_EPOCH - LATEST_EPOCH))
echo "[wal_health] s3 latest age=${S3_AGE}s"
if [[ "${S3_AGE}" -gt "${MAX_LAG}" ]]; then
  echo "[wal_health] FAIL: s3 latest object ${S3_AGE}s old > ${MAX_LAG}s" >&2
  exit 4
fi

echo "[wal_health] OK"

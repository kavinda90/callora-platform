-- Wave F5 — Auto-coaching weekly digest.

CREATE TYPE "CoachingInsightKind" AS ENUM ('STRENGTH','WEAKNESS','ACTION_ITEM','COMPARISON');
CREATE TYPE "CoachingDigestStatus" AS ENUM ('PENDING','READY','EMAILED','FAILED','SKIPPED');

CREATE TABLE "CoachingDigest" (
  "id"                TEXT PRIMARY KEY,
  "organizationId"    TEXT NOT NULL,
  "userId"            TEXT,
  "weekStartUtc"      TIMESTAMP(3) NOT NULL,
  "status"            "CoachingDigestStatus" NOT NULL DEFAULT 'PENDING',
  "callsTotal"        INTEGER NOT NULL DEFAULT 0,
  "callsConnected"    INTEGER NOT NULL DEFAULT 0,
  "callsQualified"    INTEGER NOT NULL DEFAULT 0,
  "callsBooked"       INTEGER NOT NULL DEFAULT 0,
  "avgDurationSec"    INTEGER NOT NULL DEFAULT 0,
  "orgQualifiedRate"  DOUBLE PRECISION,
  "topQuartileRate"   DOUBLE PRECISION,
  "headline"          TEXT,
  "summary"           TEXT,
  "generatedAt"       TIMESTAMP(3),
  "emailedAt"         TIMESTAMP(3),
  "errorMessage"      TEXT,
  "createdAt"         TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX "CoachingDigest_org_user_week_key"
  ON "CoachingDigest"("organizationId", "userId", "weekStartUtc");
CREATE INDEX "CoachingDigest_org_week_idx"
  ON "CoachingDigest"("organizationId", "weekStartUtc");

CREATE TABLE "CoachingInsight" (
  "id"            TEXT PRIMARY KEY,
  "digestId"      TEXT NOT NULL,
  "kind"          "CoachingInsightKind" NOT NULL,
  "title"         TEXT NOT NULL,
  "body"          TEXT NOT NULL,
  "evidenceJson"  JSONB,
  "rank"          INTEGER NOT NULL DEFAULT 0,
  "createdAt"     TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "CoachingInsight_digestId_fkey"
    FOREIGN KEY ("digestId") REFERENCES "CoachingDigest"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "CoachingInsight_digest_rank_idx"
  ON "CoachingInsight"("digestId", "rank");

-- Wave F6 — real-time conversation intelligence + number reputation defense.

-- LocalPresenceNumber: extra columns.
ALTER TABLE "LocalPresenceNumber"
  ADD COLUMN "answerRate7d"        DOUBLE PRECISION,
  ADD COLUMN "cnamLabel"           TEXT,
  ADD COLUMN "cnamRegisteredAt"    TIMESTAMP(3),
  ADD COLUMN "lastReputationAt"    TIMESTAMP(3),
  ADD COLUMN "reputationProvider"  TEXT,
  ADD COLUMN "reputationFlags"     TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  ADD COLUMN "quarantinedAt"       TIMESTAMP(3),
  ADD COLUMN "quarantineReason"    TEXT;

-- NumberReputationCheck.
CREATE TABLE "NumberReputationCheck" (
  "id"                  TEXT PRIMARY KEY,
  "numberId"            TEXT NOT NULL,
  "provider"            TEXT NOT NULL,
  "spamScore"           DOUBLE PRECISION,
  "flags"               TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  "reportedComplaints"  INTEGER,
  "rawJson"             JSONB,
  "checkedAt"           TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "NumberReputationCheck_numberId_fkey"
    FOREIGN KEY ("numberId") REFERENCES "LocalPresenceNumber"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "NumberReputationCheck_numberId_checkedAt_idx"
  ON "NumberReputationCheck"("numberId", "checkedAt");
CREATE INDEX "NumberReputationCheck_provider_checkedAt_idx"
  ON "NumberReputationCheck"("provider", "checkedAt");

-- CallSignal.
CREATE TYPE "CallSignalKind" AS ENUM ('HARD_STOP','OBJECTION','SENTIMENT_SPIKE','TALK_RATIO_ALERT','COMPETITOR_MENTION');

CREATE TABLE "CallSignal" (
  "id"             TEXT PRIMARY KEY,
  "organizationId" TEXT NOT NULL,
  "callLogId"      TEXT NOT NULL,
  "vapiCallId"     TEXT,
  "kind"           "CallSignalKind" NOT NULL,
  "label"          TEXT,
  "snippet"        TEXT,
  "sentimentScore" DOUBLE PRECISION,
  "action"         TEXT,
  "occurredAt"     TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "CallSignal_callLogId_occurredAt_idx"
  ON "CallSignal"("callLogId", "occurredAt");
CREATE INDEX "CallSignal_organizationId_kind_occurredAt_idx"
  ON "CallSignal"("organizationId", "kind", "occurredAt");

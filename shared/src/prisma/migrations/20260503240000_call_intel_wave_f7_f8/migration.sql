-- Wave F7 + F8 — shadow mode + cost rollup + scorecard + cohort funnel.

-- CallLog: cost + attribution stamps.
ALTER TABLE "CallLog"
  ADD COLUMN "outboundNumberId"   TEXT,
  ADD COLUMN "outboundAreaCode"   TEXT,
  ADD COLUMN "campaignId"         TEXT,
  ADD COLUMN "promptVariantId"    TEXT,
  ADD COLUMN "vapiCostCents"      INTEGER,
  ADD COLUMN "geminiTokensIn"     INTEGER,
  ADD COLUMN "geminiTokensOut"    INTEGER;
CREATE INDEX "CallLog_campaignId_createdAt_idx"      ON "CallLog"("campaignId", "createdAt");
CREATE INDEX "CallLog_promptVariantId_createdAt_idx" ON "CallLog"("promptVariantId", "createdAt");
CREATE INDEX "CallLog_outboundAreaCode_createdAt_idx" ON "CallLog"("outboundAreaCode", "createdAt");

-- F7 enums.
CREATE TYPE "ShadowRunStatus" AS ENUM ('PENDING','RUNNING','COMPLETED','FAILED');
CREATE TYPE "ShadowOutcome"  AS ENUM ('BOOKED','QUALIFIED','REJECTED','NO_CHANGE','UNKNOWN');

CREATE TABLE "PromptShadowRun" (
  "id"             TEXT PRIMARY KEY,
  "organizationId" TEXT NOT NULL,
  "variantId"      TEXT NOT NULL,
  "daysBack"       INTEGER NOT NULL DEFAULT 7,
  "filterIndustry" TEXT,
  "filterPersona"  TEXT,
  "sampleSize"     INTEGER NOT NULL DEFAULT 20,
  "status"         "ShadowRunStatus" NOT NULL DEFAULT 'PENDING',
  "totalRuns"      INTEGER NOT NULL DEFAULT 0,
  "estBooked"      INTEGER NOT NULL DEFAULT 0,
  "estQualified"   INTEGER NOT NULL DEFAULT 0,
  "estRejected"    INTEGER NOT NULL DEFAULT 0,
  "estNoChange"    INTEGER NOT NULL DEFAULT 0,
  "errorMessage"   TEXT,
  "createdAt"      TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "startedAt"      TIMESTAMP(3),
  "completedAt"    TIMESTAMP(3)
);
CREATE INDEX "PromptShadowRun_organizationId_status_idx" ON "PromptShadowRun"("organizationId", "status");
CREATE INDEX "PromptShadowRun_variantId_createdAt_idx"   ON "PromptShadowRun"("variantId", "createdAt");

CREATE TABLE "PromptShadowResult" (
  "id"              TEXT PRIMARY KEY,
  "shadowRunId"     TEXT NOT NULL,
  "sourceCallLogId" TEXT NOT NULL,
  "estOutcome"      "ShadowOutcome" NOT NULL DEFAULT 'UNKNOWN',
  "reason"          TEXT,
  "actualOutcome"   TEXT,
  "createdAt"       TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "PromptShadowResult_shadowRunId_fkey"
    FOREIGN KEY ("shadowRunId") REFERENCES "PromptShadowRun"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "PromptShadowResult_shadowRunId_sourceCallLogId_key"
  ON "PromptShadowResult"("shadowRunId", "sourceCallLogId");
CREATE INDEX "PromptShadowResult_shadowRunId_idx" ON "PromptShadowResult"("shadowRunId");

-- F7 cost rollup.
CREATE TABLE "CampaignCostRollup" (
  "id"                TEXT PRIMARY KEY,
  "organizationId"    TEXT NOT NULL,
  "dayUtc"            TIMESTAMP(3) NOT NULL,
  "campaignId"        TEXT,
  "promptVariantId"   TEXT,
  "areaCode"          TEXT,
  "callsTotal"        INTEGER NOT NULL DEFAULT 0,
  "callsConnected"    INTEGER NOT NULL DEFAULT 0,
  "callsQualified"    INTEGER NOT NULL DEFAULT 0,
  "callsBooked"       INTEGER NOT NULL DEFAULT 0,
  "vapiCostCents"     INTEGER NOT NULL DEFAULT 0,
  "geminiTokensIn"    INTEGER NOT NULL DEFAULT 0,
  "geminiTokensOut"   INTEGER NOT NULL DEFAULT 0,
  "numberRentalCents" INTEGER NOT NULL DEFAULT 0,
  "createdAt"         TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"         TIMESTAMP(3) NOT NULL
);
CREATE UNIQUE INDEX "CampaignCostRollup_unique"
  ON "CampaignCostRollup"("organizationId", "dayUtc", "campaignId", "promptVariantId", "areaCode");
CREATE INDEX "CampaignCostRollup_organizationId_dayUtc_idx"
  ON "CampaignCostRollup"("organizationId", "dayUtc");

-- F8 scorecard.
CREATE TABLE "CallScorecard" (
  "id"                  TEXT PRIMARY KEY,
  "organizationId"      TEXT NOT NULL,
  "callLogId"           TEXT NOT NULL UNIQUE,
  "leadId"              TEXT,
  "userId"              TEXT,
  "promptVariantId"     TEXT,
  "score"               INTEGER NOT NULL DEFAULT 0,
  "pacingScore"         INTEGER NOT NULL DEFAULT 0,
  "interruptionScore"   INTEGER NOT NULL DEFAULT 0,
  "objectionScore"      INTEGER NOT NULL DEFAULT 0,
  "confirmationScore"   INTEGER NOT NULL DEFAULT 0,
  "followThroughScore"  INTEGER NOT NULL DEFAULT 0,
  "critique"            TEXT,
  "flaggedForReview"    BOOLEAN NOT NULL DEFAULT FALSE,
  "scoredAt"            TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "CallScorecard_organizationId_scoredAt_idx" ON "CallScorecard"("organizationId", "scoredAt");
CREATE INDEX "CallScorecard_organizationId_flaggedForReview_idx" ON "CallScorecard"("organizationId", "flaggedForReview");
CREATE INDEX "CallScorecard_userId_scoredAt_idx" ON "CallScorecard"("userId", "scoredAt");

-- F8 cohort funnel.
CREATE TABLE "CohortFunnelSnapshot" (
  "id"              TEXT PRIMARY KEY,
  "organizationId"  TEXT NOT NULL,
  "weekStartUtc"    TIMESTAMP(3) NOT NULL,
  "cohortKey"       TEXT NOT NULL,
  "industry"        TEXT,
  "areaCode"        TEXT,
  "hourBucket"      INTEGER,
  "promptVariantId" TEXT,
  "leadsTotal"      INTEGER NOT NULL DEFAULT 0,
  "dialed"          INTEGER NOT NULL DEFAULT 0,
  "connected"       INTEGER NOT NULL DEFAULT 0,
  "qualified"       INTEGER NOT NULL DEFAULT 0,
  "booked"          INTEGER NOT NULL DEFAULT 0,
  "won"             INTEGER NOT NULL DEFAULT 0,
  "medianTtcSec"    INTEGER,
  "createdAt"       TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX "CohortFunnelSnapshot_unique" ON "CohortFunnelSnapshot"("organizationId", "weekStartUtc", "cohortKey");
CREATE INDEX "CohortFunnelSnapshot_organizationId_weekStartUtc_idx" ON "CohortFunnelSnapshot"("organizationId", "weekStartUtc");
CREATE INDEX "CohortFunnelSnapshot_promptVariantId_idx" ON "CohortFunnelSnapshot"("promptVariantId");

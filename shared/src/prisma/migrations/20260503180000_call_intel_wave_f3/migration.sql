-- Wave F3 — prompt A/B testing + per-(industry, persona) overrides
-- + Google Calendar / Outlook sync.

-- CalendarBooking: external sync columns.
ALTER TABLE "CalendarBooking"
  ADD COLUMN "externalProvider"   TEXT,
  ADD COLUMN "externalCalendarId" TEXT,
  ADD COLUMN "externalEventId"    TEXT,
  ADD COLUMN "syncStatus"         TEXT,
  ADD COLUMN "syncError"          TEXT;

-- Enums.
CREATE TYPE "PromptVariantStatus" AS ENUM ('DRAFT','ACTIVE','PAUSED','WINNER','LOSER','ARCHIVED');
CREATE TYPE "PromptOutcome" AS ENUM ('PENDING','NO_ANSWER','CONNECTED','QUALIFIED','BOOKED','REJECTED','ERROR');
CREATE TYPE "CalendarProvider" AS ENUM ('GOOGLE','OUTLOOK');
CREATE TYPE "CalendarConnectionStatus" AS ENUM ('ACTIVE','REVOKED','ERROR');

-- PromptVariant.
CREATE TABLE "PromptVariant" (
  "id"             TEXT PRIMARY KEY,
  "organizationId" TEXT NOT NULL,
  "industry"       TEXT,
  "persona"        TEXT,
  "name"           TEXT NOT NULL,
  "body"           TEXT NOT NULL,
  "status"         "PromptVariantStatus" NOT NULL DEFAULT 'DRAFT',
  "weight"         INTEGER NOT NULL DEFAULT 0,
  "trials"         INTEGER NOT NULL DEFAULT 0,
  "connected"      INTEGER NOT NULL DEFAULT 0,
  "qualified"      INTEGER NOT NULL DEFAULT 0,
  "booked"         INTEGER NOT NULL DEFAULT 0,
  "promotedAt"     TIMESTAMP(3),
  "createdAt"      TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"      TIMESTAMP(3) NOT NULL
);
CREATE INDEX "PromptVariant_organizationId_status_idx"
  ON "PromptVariant"("organizationId", "status");
CREATE INDEX "PromptVariant_organizationId_industry_persona_status_idx"
  ON "PromptVariant"("organizationId", "industry", "persona", "status");

-- PromptTrial.
CREATE TABLE "PromptTrial" (
  "id"             TEXT PRIMARY KEY,
  "organizationId" TEXT NOT NULL,
  "variantId"      TEXT NOT NULL,
  "callLogId"      TEXT,
  "vapiCallId"     TEXT,
  "leadId"         TEXT,
  "industry"       TEXT,
  "persona"        TEXT,
  "outcome"        "PromptOutcome" NOT NULL DEFAULT 'PENDING',
  "attributedAt"   TIMESTAMP(3),
  "createdAt"      TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "PromptTrial_variantId_fkey"
    FOREIGN KEY ("variantId") REFERENCES "PromptVariant"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "PromptTrial_vapiCallId_key" ON "PromptTrial"("vapiCallId");
CREATE INDEX "PromptTrial_organizationId_createdAt_idx"
  ON "PromptTrial"("organizationId", "createdAt");
CREATE INDEX "PromptTrial_variantId_outcome_idx"
  ON "PromptTrial"("variantId", "outcome");

-- CalendarConnection.
CREATE TABLE "CalendarConnection" (
  "id"             TEXT PRIMARY KEY,
  "organizationId" TEXT NOT NULL,
  "provider"       "CalendarProvider" NOT NULL,
  "accountEmail"   TEXT NOT NULL,
  "accessToken"    TEXT NOT NULL,
  "refreshToken"   TEXT,
  "tokenExpiresAt" TIMESTAMP(3),
  "calendarId"     TEXT NOT NULL DEFAULT 'primary',
  "scope"          TEXT,
  "status"         "CalendarConnectionStatus" NOT NULL DEFAULT 'ACTIVE',
  "lastSyncedAt"   TIMESTAMP(3),
  "errorMessage"   TEXT,
  "createdAt"      TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"      TIMESTAMP(3) NOT NULL
);
CREATE UNIQUE INDEX "CalendarConnection_organizationId_provider_accountEmail_key"
  ON "CalendarConnection"("organizationId", "provider", "accountEmail");
CREATE INDEX "CalendarConnection_organizationId_status_idx"
  ON "CalendarConnection"("organizationId", "status");

-- Wave G1 — GoHighLevel integration.

CREATE TYPE "GhlConnectionStatus" AS ENUM ('ACTIVE','REVOKED','ERROR');

CREATE TABLE "GhlConnection" (
  "id"               TEXT PRIMARY KEY,
  "organizationId"   TEXT NOT NULL UNIQUE,
  "ghlLocationId"    TEXT NOT NULL,
  "ghlCompanyId"     TEXT,
  "accessToken"      TEXT NOT NULL,
  "refreshToken"     TEXT NOT NULL,
  "tokenExpiresAt"   TIMESTAMP(3) NOT NULL,
  "scope"            TEXT,
  "installedByEmail" TEXT,
  "status"           "GhlConnectionStatus" NOT NULL DEFAULT 'ACTIVE',
  "fieldMapJson"     JSONB,
  "syncContactsIn"   BOOLEAN NOT NULL DEFAULT TRUE,
  "syncCallLogsOut"  BOOLEAN NOT NULL DEFAULT TRUE,
  "syncBookingsOut"  BOOLEAN NOT NULL DEFAULT TRUE,
  "statusFieldId"    TEXT,
  "lastSyncedAt"     TIMESTAMP(3),
  "errorMessage"     TEXT,
  "createdAt"        TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"        TIMESTAMP(3) NOT NULL
);
CREATE INDEX "GhlConnection_ghlLocationId_idx" ON "GhlConnection"("ghlLocationId");
CREATE INDEX "GhlConnection_status_idx" ON "GhlConnection"("status");

CREATE TABLE "GhlSyncEvent" (
  "id"             TEXT PRIMARY KEY,
  "organizationId" TEXT NOT NULL,
  "direction"      TEXT NOT NULL,
  "eventType"      TEXT NOT NULL,
  "externalId"     TEXT,
  "internalId"     TEXT,
  "status"         TEXT NOT NULL DEFAULT 'QUEUED',
  "errorMessage"   TEXT,
  "payloadJson"    JSONB,
  "createdAt"      TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "processedAt"    TIMESTAMP(3)
);
CREATE INDEX "GhlSyncEvent_organizationId_createdAt_idx"
  ON "GhlSyncEvent"("organizationId", "createdAt");
CREATE INDEX "GhlSyncEvent_externalId_idx" ON "GhlSyncEvent"("externalId");
CREATE INDEX "GhlSyncEvent_internalId_eventType_idx"
  ON "GhlSyncEvent"("internalId", "eventType");

-- Contact: GHL linkage column.
ALTER TABLE "Contact" ADD COLUMN "ghlContactId" TEXT;
CREATE UNIQUE INDEX "Contact_organizationId_ghlContactId_key"
  ON "Contact"("organizationId", "ghlContactId")
  WHERE "ghlContactId" IS NOT NULL;
CREATE INDEX "Contact_ghlContactId_idx" ON "Contact"("ghlContactId");

-- Wave O3 — per-tenant fairness + operator unit economics.

CREATE TABLE "TenantConcurrency" (
  "id"                TEXT PRIMARY KEY,
  "organizationId"    TEXT NOT NULL UNIQUE,
  "callConcurrency"   INTEGER NOT NULL DEFAULT 2,
  "emailConcurrency"  INTEGER NOT NULL DEFAULT 5,
  "throttledUntil"    TIMESTAMP(3),
  "throttledReason"   TEXT,
  "createdAt"         TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"         TIMESTAMP(3) NOT NULL
);

CREATE TABLE "TenantMarginSnapshot" (
  "id"                 TEXT PRIMARY KEY,
  "organizationId"     TEXT NOT NULL,
  "dayUtc"             TIMESTAMP(3) NOT NULL,
  "revenueCents"       INTEGER NOT NULL DEFAULT 0,
  "vapiCostCents"      INTEGER NOT NULL DEFAULT 0,
  "geminiCostCents"    INTEGER NOT NULL DEFAULT 0,
  "numberRentalCents"  INTEGER NOT NULL DEFAULT 0,
  "emailCostCents"     INTEGER NOT NULL DEFAULT 0,
  "grossMarginCents"   INTEGER NOT NULL DEFAULT 0,
  "callsTotal"         INTEGER NOT NULL DEFAULT 0,
  "emailsTotal"        INTEGER NOT NULL DEFAULT 0,
  "qualifiedTotal"     INTEGER NOT NULL DEFAULT 0,
  "createdAt"          TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"          TIMESTAMP(3) NOT NULL
);
CREATE UNIQUE INDEX "TenantMarginSnapshot_unique"
  ON "TenantMarginSnapshot"("organizationId", "dayUtc");
CREATE INDEX "TenantMarginSnapshot_dayUtc_grossMarginCents_idx"
  ON "TenantMarginSnapshot"("dayUtc", "grossMarginCents");
CREATE INDEX "TenantMarginSnapshot_organizationId_dayUtc_idx"
  ON "TenantMarginSnapshot"("organizationId", "dayUtc");

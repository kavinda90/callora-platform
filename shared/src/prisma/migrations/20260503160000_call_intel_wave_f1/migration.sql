-- Wave F1 — Pre-call intelligence
-- Lead enrichment, AI scoring, best-time predictor, intent events.

ALTER TABLE "Lead" ADD COLUMN "enrichmentJson" JSONB;
ALTER TABLE "Lead" ADD COLUMN "enrichedAt" TIMESTAMP(3);
ALTER TABLE "Lead" ADD COLUMN "score" INTEGER;
ALTER TABLE "Lead" ADD COLUMN "scoreReason" TEXT;
ALTER TABLE "Lead" ADD COLUMN "scoredAt" TIMESTAMP(3);
ALTER TABLE "Lead" ADD COLUMN "bestCallHourLocal" INTEGER;
ALTER TABLE "Lead" ADD COLUMN "bestCallDow" INTEGER;
ALTER TABLE "Lead" ADD COLUMN "industry" TEXT;

CREATE INDEX "Lead_score_idx" ON "Lead"("score" DESC);
CREATE INDEX "Lead_organizationId_score_idx" ON "Lead"("organizationId", "score" DESC);

CREATE TYPE "LeadIntentKind" AS ENUM (
  'WEBSITE_VISIT', 'EMAIL_OPEN', 'EMAIL_CLICK', 'FORM_FILL',
  'CHECKOUT_ABANDONED', 'PRICING_VIEW', 'CUSTOM'
);

CREATE TABLE "LeadIntentEvent" (
  "id" TEXT NOT NULL,
  "leadId" TEXT NOT NULL,
  "organizationId" TEXT NOT NULL,
  "kind" "LeadIntentKind" NOT NULL,
  "weight" INTEGER NOT NULL DEFAULT 10,
  "metadata" JSONB,
  "occurredAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "LeadIntentEvent_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "LeadIntentEvent_leadId_occurredAt_idx"
  ON "LeadIntentEvent"("leadId", "occurredAt");
CREATE INDEX "LeadIntentEvent_organizationId_occurredAt_idx"
  ON "LeadIntentEvent"("organizationId", "occurredAt");

-- Wave G2 — GHL Opportunity sync + workflow integration.

ALTER TABLE "Deal"
  ADD COLUMN "ghlOpportunityId"   TEXT,
  ADD COLUMN "ghlPipelineId"      TEXT,
  ADD COLUMN "ghlPipelineStageId" TEXT;

CREATE INDEX "Deal_ghlOpportunityId_idx" ON "Deal"("ghlOpportunityId");

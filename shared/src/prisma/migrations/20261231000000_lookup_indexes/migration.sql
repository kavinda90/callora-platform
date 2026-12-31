-- CAL-168, CAL-280, CAL-290: indexes only, no data changes.
-- Leads of a campaign, and the sweep for due calls (every minute).
CREATE INDEX "Lead_campaignId_status_nextCallAt_idx" ON "Lead"("campaignId", "status", "nextCallAt");
CREATE INDEX "Lead_organizationId_phone_idx" ON "Lead"("organizationId", "phone");
CREATE INDEX "Task_leadId_idx" ON "Task"("leadId");
CREATE INDEX "Task_contactId_idx" ON "Task"("contactId");
CREATE INDEX "Note_organizationId_idx" ON "Note"("organizationId");
-- Deleting a customer looks up the sends of each step.
CREATE INDEX "ColdSend_stepId_idx" ON "ColdSend"("stepId");

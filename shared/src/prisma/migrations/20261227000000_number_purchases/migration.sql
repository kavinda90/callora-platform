-- AlterTable
ALTER TABLE "OrgVapiNumber" ADD COLUMN     "releaseAfter" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "NumberPurchase" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "accountSid" TEXT NOT NULL,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "twilioSid" TEXT,
    "e164" TEXT,
    "givenBackAt" TIMESTAMP(3),

    CONSTRAINT "NumberPurchase_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "NumberPurchase_name_idx" ON "NumberPurchase"("name");

-- CreateIndex
CREATE INDEX "NumberPurchase_givenBackAt_startedAt_idx" ON "NumberPurchase"("givenBackAt", "startedAt");

-- CreateIndex
CREATE INDEX "EmailLog_providerMessageId_idx" ON "EmailLog"("providerMessageId");

-- CreateIndex
CREATE INDEX "CallLog_leadId_createdAt_idx" ON "CallLog"("leadId", "createdAt");

-- CreateIndex
CREATE INDEX "OrgVapiNumber_releaseAfter_idx" ON "OrgVapiNumber"("releaseAfter");


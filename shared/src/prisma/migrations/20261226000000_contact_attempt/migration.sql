-- CreateEnum
CREATE TYPE "ContactChannel" AS ENUM ('CALL', 'EMAIL');

-- CreateEnum
CREATE TYPE "ContactAttemptState" AS ENUM ('CLAIMED', 'ACCEPTED', 'UNKNOWN', 'RELEASED');

-- AlterEnum
ALTER TYPE "EmailSendStatus" ADD VALUE 'UNKNOWN';

-- AlterEnum
ALTER TYPE "ColdSendStatus" ADD VALUE 'UNKNOWN';

-- AlterEnum
ALTER TYPE "OutreachRecipientStatus" ADD VALUE 'UNKNOWN';

-- CreateTable
CREATE TABLE "ContactAttempt" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "channel" "ContactChannel" NOT NULL,
    "stepKey" TEXT NOT NULL,
    "destination" TEXT NOT NULL,
    "campaignId" TEXT,
    "leadId" TEXT,
    "recipientId" TEXT,
    "state" "ContactAttemptState" NOT NULL DEFAULT 'CLAIMED',
    "units" INTEGER NOT NULL DEFAULT 0,
    "vendorId" TEXT,
    "claimedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "settledAt" TIMESTAMP(3),

    CONSTRAINT "ContactAttempt_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "ContactAttempt_stepKey_key" ON "ContactAttempt"("stepKey");

-- CreateIndex
CREATE UNIQUE INDEX "ContactAttempt_vendorId_key" ON "ContactAttempt"("vendorId");

-- CreateIndex
CREATE INDEX "ContactAttempt_state_claimedAt_idx" ON "ContactAttempt"("state", "claimedAt");

-- CreateIndex
CREATE INDEX "ContactAttempt_organizationId_campaignId_destination_idx" ON "ContactAttempt"("organizationId", "campaignId", "destination");

-- CreateIndex
CREATE INDEX "ContactAttempt_leadId_idx" ON "ContactAttempt"("leadId");

-- AddForeignKey
ALTER TABLE "ContactAttempt" ADD CONSTRAINT "ContactAttempt_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ContactAttempt" ADD CONSTRAINT "ContactAttempt_leadId_fkey" FOREIGN KEY ("leadId") REFERENCES "Lead"("id") ON DELETE CASCADE ON UPDATE CASCADE;


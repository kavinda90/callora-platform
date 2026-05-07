-- Cold Email — Wave A
-- Pool-managed sending domains, multi-step sequences, free verification cache.
-- Existing EmailSuppression + ResendWebhookEvent are reused (not modified).

-- =====================================================================
-- Enums
-- =====================================================================

CREATE TYPE "ColdEmailDomainStatus" AS ENUM (
  'PENDING_DNS', 'VERIFYING', 'WARMING', 'ACTIVE', 'COOLDOWN', 'SUSPENDED'
);

CREATE TYPE "ColdEmailSenderStatus" AS ENUM ('ACTIVE', 'PAUSED');

CREATE TYPE "ColdSequenceStatus" AS ENUM (
  'DRAFT', 'RUNNING', 'PAUSED', 'COMPLETED', 'ARCHIVED'
);

CREATE TYPE "ColdRecipientStatus" AS ENUM (
  'PENDING', 'ACTIVE', 'REPLIED', 'BOUNCED', 'UNSUBSCRIBED', 'COMPLETED', 'PAUSED', 'SKIPPED'
);

CREATE TYPE "ColdSendStatus" AS ENUM (
  'QUEUED', 'SENT', 'DELIVERED', 'OPENED', 'CLICKED', 'BOUNCED', 'COMPLAINED', 'FAILED', 'SKIPPED'
);

CREATE TYPE "ColdVerificationResult" AS ENUM (
  'VALID', 'INVALID', 'RISKY', 'DISPOSABLE', 'ROLE', 'UNKNOWN'
);

-- =====================================================================
-- ColdEmailDomain
-- =====================================================================

CREATE TABLE "ColdEmailDomain" (
  "id" TEXT NOT NULL,
  "domain" TEXT NOT NULL,
  "resendDomainId" TEXT,
  "region" TEXT,
  "status" "ColdEmailDomainStatus" NOT NULL DEFAULT 'PENDING_DNS',
  "spfVerified" BOOLEAN NOT NULL DEFAULT false,
  "dkimVerified" BOOLEAN NOT NULL DEFAULT false,
  "dmarcVerified" BOOLEAN NOT NULL DEFAULT false,
  "lastVerifiedAt" TIMESTAMP(3),
  "warmupStartedAt" TIMESTAMP(3),
  "dailyCapCurrent" INTEGER NOT NULL DEFAULT 20,
  "dailyCapTarget" INTEGER NOT NULL DEFAULT 200,
  "warmupRampPerDay" INTEGER NOT NULL DEFAULT 20,
  "dayOfYearCounter" INTEGER,
  "sentToday" INTEGER NOT NULL DEFAULT 0,
  "reputationScore" DOUBLE PRECISION NOT NULL DEFAULT 100,
  "consecutiveBadDays" INTEGER NOT NULL DEFAULT 0,
  "cooldownUntil" TIMESTAMP(3),
  "rotationWeight" INTEGER NOT NULL DEFAULT 1,
  "notes" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "ColdEmailDomain_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "ColdEmailDomain_domain_key" ON "ColdEmailDomain"("domain");
CREATE UNIQUE INDEX "ColdEmailDomain_resendDomainId_key" ON "ColdEmailDomain"("resendDomainId");
CREATE INDEX "ColdEmailDomain_status_idx" ON "ColdEmailDomain"("status");
CREATE INDEX "ColdEmailDomain_cooldownUntil_idx" ON "ColdEmailDomain"("cooldownUntil");

-- =====================================================================
-- ColdEmailSender
-- =====================================================================

CREATE TABLE "ColdEmailSender" (
  "id" TEXT NOT NULL,
  "domainId" TEXT NOT NULL,
  "fromEmail" TEXT NOT NULL,
  "fromName" TEXT NOT NULL,
  "replyToEmail" TEXT,
  "signatureHtml" TEXT,
  "status" "ColdEmailSenderStatus" NOT NULL DEFAULT 'ACTIVE',
  "dailyCap" INTEGER NOT NULL DEFAULT 50,
  "dayOfYearCounter" INTEGER,
  "sentToday" INTEGER NOT NULL DEFAULT 0,
  "lastSentAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "ColdEmailSender_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "ColdEmailSender_domainId_fkey"
    FOREIGN KEY ("domainId") REFERENCES "ColdEmailDomain"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "ColdEmailSender_fromEmail_key" ON "ColdEmailSender"("fromEmail");
CREATE INDEX "ColdEmailSender_domainId_status_idx" ON "ColdEmailSender"("domainId", "status");

-- =====================================================================
-- ColdEmailDomainReputation
-- =====================================================================

CREATE TABLE "ColdEmailDomainReputation" (
  "id" TEXT NOT NULL,
  "domainId" TEXT NOT NULL,
  "date" DATE NOT NULL,
  "spamRate" DOUBLE PRECISION,
  "ipReputation" TEXT,
  "domainReputation" TEXT,
  "bounceCount" INTEGER NOT NULL DEFAULT 0,
  "complaintCount" INTEGER NOT NULL DEFAULT 0,
  "blacklistHits" TEXT[],
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ColdEmailDomainReputation_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "ColdEmailDomainReputation_domainId_fkey"
    FOREIGN KEY ("domainId") REFERENCES "ColdEmailDomain"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "ColdEmailDomainReputation_domainId_date_key"
  ON "ColdEmailDomainReputation"("domainId", "date");

-- =====================================================================
-- ColdEmailVerification
-- =====================================================================

CREATE TABLE "ColdEmailVerification" (
  "id" TEXT NOT NULL,
  "email" TEXT NOT NULL,
  "result" "ColdVerificationResult" NOT NULL,
  "provider" TEXT NOT NULL DEFAULT 'internal_mx',
  "mxHost" TEXT,
  "reason" TEXT,
  "checkedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "expiresAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "ColdEmailVerification_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "ColdEmailVerification_email_key" ON "ColdEmailVerification"("email");
CREATE INDEX "ColdEmailVerification_expiresAt_idx" ON "ColdEmailVerification"("expiresAt");

-- =====================================================================
-- ColdSequence
-- =====================================================================

CREATE TABLE "ColdSequence" (
  "id" TEXT NOT NULL,
  "organizationId" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "status" "ColdSequenceStatus" NOT NULL DEFAULT 'DRAFT',
  "personaFromName" TEXT NOT NULL,
  "personaReplyTo" TEXT,
  "personaSignatureHtml" TEXT,
  "sendingDays" INTEGER[] DEFAULT ARRAY[1,2,3,4,5]::INTEGER[],
  "sendingStartHour" INTEGER NOT NULL DEFAULT 9,
  "sendingEndHour" INTEGER NOT NULL DEFAULT 17,
  "defaultTimezone" TEXT NOT NULL DEFAULT 'America/New_York',
  "stopOnReply" BOOLEAN NOT NULL DEFAULT true,
  "stopOnClick" BOOLEAN NOT NULL DEFAULT false,
  "throttlePerHour" INTEGER NOT NULL DEFAULT 60,
  "totalRecipients" INTEGER NOT NULL DEFAULT 0,
  "totalSent" INTEGER NOT NULL DEFAULT 0,
  "totalDelivered" INTEGER NOT NULL DEFAULT 0,
  "totalOpened" INTEGER NOT NULL DEFAULT 0,
  "totalClicked" INTEGER NOT NULL DEFAULT 0,
  "totalReplied" INTEGER NOT NULL DEFAULT 0,
  "totalBounced" INTEGER NOT NULL DEFAULT 0,
  "totalUnsubscribed" INTEGER NOT NULL DEFAULT 0,
  "totalComplained" INTEGER NOT NULL DEFAULT 0,
  "launchedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  "deletedAt" TIMESTAMP(3),
  CONSTRAINT "ColdSequence_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "ColdSequence_organizationId_status_idx" ON "ColdSequence"("organizationId", "status");
CREATE INDEX "ColdSequence_deletedAt_idx" ON "ColdSequence"("deletedAt");

-- =====================================================================
-- ColdSequenceStep
-- =====================================================================

CREATE TABLE "ColdSequenceStep" (
  "id" TEXT NOT NULL,
  "sequenceId" TEXT NOT NULL,
  "order" INTEGER NOT NULL,
  "waitDays" INTEGER NOT NULL DEFAULT 0,
  "subjectTemplate" TEXT NOT NULL,
  "bodyTemplate" TEXT NOT NULL,
  "textBodyTemplate" TEXT,
  "useAiOpener" BOOLEAN NOT NULL DEFAULT false,
  "threadWithPrev" BOOLEAN NOT NULL DEFAULT true,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "ColdSequenceStep_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "ColdSequenceStep_sequenceId_fkey"
    FOREIGN KEY ("sequenceId") REFERENCES "ColdSequence"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "ColdSequenceStep_sequenceId_order_key"
  ON "ColdSequenceStep"("sequenceId", "order");

-- =====================================================================
-- ColdRecipient
-- =====================================================================

CREATE TABLE "ColdRecipient" (
  "id" TEXT NOT NULL,
  "sequenceId" TEXT NOT NULL,
  "organizationId" TEXT NOT NULL,
  "email" TEXT NOT NULL,
  "contactId" TEXT,
  "leadId" TEXT,
  "vars" JSONB NOT NULL DEFAULT '{}',
  "assignedSenderId" TEXT,
  "threadId" TEXT,
  "status" "ColdRecipientStatus" NOT NULL DEFAULT 'PENDING',
  "currentStep" INTEGER NOT NULL DEFAULT 0,
  "nextSendAt" TIMESTAMP(3),
  "unsubToken" TEXT NOT NULL,
  "verificationResult" "ColdVerificationResult",
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "ColdRecipient_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "ColdRecipient_sequenceId_fkey"
    FOREIGN KEY ("sequenceId") REFERENCES "ColdSequence"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "ColdRecipient_assignedSenderId_fkey"
    FOREIGN KEY ("assignedSenderId") REFERENCES "ColdEmailSender"("id") ON DELETE SET NULL ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "ColdRecipient_sequenceId_email_key" ON "ColdRecipient"("sequenceId", "email");
CREATE UNIQUE INDEX "ColdRecipient_unsubToken_key" ON "ColdRecipient"("unsubToken");
CREATE INDEX "ColdRecipient_sequenceId_status_nextSendAt_idx"
  ON "ColdRecipient"("sequenceId", "status", "nextSendAt");
CREATE INDEX "ColdRecipient_organizationId_status_idx"
  ON "ColdRecipient"("organizationId", "status");

-- =====================================================================
-- ColdSend
-- =====================================================================

CREATE TABLE "ColdSend" (
  "id" TEXT NOT NULL,
  "sequenceId" TEXT NOT NULL,
  "recipientId" TEXT NOT NULL,
  "stepId" TEXT NOT NULL,
  "organizationId" TEXT NOT NULL,
  "senderId" TEXT,
  "email" TEXT NOT NULL,
  "subject" TEXT NOT NULL,
  "bodyHtml" TEXT NOT NULL,
  "status" "ColdSendStatus" NOT NULL DEFAULT 'QUEUED',
  "providerMessageId" TEXT,
  "threadId" TEXT,
  "sentAt" TIMESTAMP(3),
  "deliveredAt" TIMESTAMP(3),
  "openedAt" TIMESTAMP(3),
  "openCount" INTEGER NOT NULL DEFAULT 0,
  "clickedAt" TIMESTAMP(3),
  "clickCount" INTEGER NOT NULL DEFAULT 0,
  "bouncedAt" TIMESTAMP(3),
  "complainedAt" TIMESTAMP(3),
  "failedAt" TIMESTAMP(3),
  "errorMessage" TEXT,
  "skipReason" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ColdSend_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "ColdSend_sequenceId_fkey"
    FOREIGN KEY ("sequenceId") REFERENCES "ColdSequence"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "ColdSend_recipientId_fkey"
    FOREIGN KEY ("recipientId") REFERENCES "ColdRecipient"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "ColdSend_stepId_fkey"
    FOREIGN KEY ("stepId") REFERENCES "ColdSequenceStep"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "ColdSend_senderId_fkey"
    FOREIGN KEY ("senderId") REFERENCES "ColdEmailSender"("id") ON DELETE SET NULL ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "ColdSend_providerMessageId_key" ON "ColdSend"("providerMessageId");
CREATE INDEX "ColdSend_sequenceId_status_idx" ON "ColdSend"("sequenceId", "status");
CREATE INDEX "ColdSend_recipientId_createdAt_idx" ON "ColdSend"("recipientId", "createdAt");
CREATE INDEX "ColdSend_organizationId_status_createdAt_idx"
  ON "ColdSend"("organizationId", "status", "createdAt");
CREATE INDEX "ColdSend_providerMessageId_idx" ON "ColdSend"("providerMessageId");

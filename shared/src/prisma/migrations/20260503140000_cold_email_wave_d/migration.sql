-- Cold Email — Wave D
-- Multi-channel outreach (email + call interleaved).
-- Spend cap + Stripe metered overage live in code (no schema change for those).

CREATE TYPE "OutreachStepKind" AS ENUM ('EMAIL', 'CALL', 'WAIT');

CREATE TYPE "OutreachSequenceStatus" AS ENUM (
  'DRAFT', 'RUNNING', 'PAUSED', 'COMPLETED', 'ARCHIVED'
);

CREATE TYPE "OutreachRecipientStatus" AS ENUM (
  'PENDING', 'ACTIVE', 'STOPPED', 'REPLIED', 'BOOKED',
  'UNSUBSCRIBED', 'BOUNCED', 'COMPLETED', 'PAUSED', 'SKIPPED'
);

CREATE TABLE "OutreachSequence" (
  "id" TEXT NOT NULL,
  "organizationId" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "status" "OutreachSequenceStatus" NOT NULL DEFAULT 'DRAFT',
  "personaFromName" TEXT NOT NULL,
  "personaReplyTo" TEXT,
  "personaSignatureHtml" TEXT,
  "sendingDays" INTEGER[] DEFAULT ARRAY[1,2,3,4,5]::INTEGER[],
  "sendingStartHour" INTEGER NOT NULL DEFAULT 9,
  "sendingEndHour" INTEGER NOT NULL DEFAULT 17,
  "defaultTimezone" TEXT NOT NULL DEFAULT 'America/New_York',
  "stopOnReply" BOOLEAN NOT NULL DEFAULT true,
  "stopOnCallBooked" BOOLEAN NOT NULL DEFAULT true,
  "totalRecipients" INTEGER NOT NULL DEFAULT 0,
  "totalSent" INTEGER NOT NULL DEFAULT 0,
  "totalReplied" INTEGER NOT NULL DEFAULT 0,
  "totalBooked" INTEGER NOT NULL DEFAULT 0,
  "launchedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  "deletedAt" TIMESTAMP(3),
  CONSTRAINT "OutreachSequence_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "OutreachSequence_organizationId_status_idx"
  ON "OutreachSequence"("organizationId", "status");
CREATE INDEX "OutreachSequence_deletedAt_idx" ON "OutreachSequence"("deletedAt");

CREATE TABLE "OutreachStep" (
  "id" TEXT NOT NULL,
  "sequenceId" TEXT NOT NULL,
  "order" INTEGER NOT NULL,
  "kind" "OutreachStepKind" NOT NULL,
  "waitDays" INTEGER NOT NULL DEFAULT 0,
  "subjectTemplate" TEXT,
  "bodyTemplate" TEXT,
  "textBodyTemplate" TEXT,
  "useAiOpener" BOOLEAN NOT NULL DEFAULT false,
  "threadWithPrev" BOOLEAN NOT NULL DEFAULT true,
  "callPrompt" TEXT,
  "callMaxDurationSec" INTEGER NOT NULL DEFAULT 300,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "OutreachStep_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "OutreachStep_sequenceId_fkey"
    FOREIGN KEY ("sequenceId") REFERENCES "OutreachSequence"("id")
    ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "OutreachStep_sequenceId_order_key"
  ON "OutreachStep"("sequenceId", "order");

CREATE TABLE "OutreachRecipient" (
  "id" TEXT NOT NULL,
  "sequenceId" TEXT NOT NULL,
  "organizationId" TEXT NOT NULL,
  "email" TEXT,
  "phone" TEXT,
  "contactId" TEXT,
  "leadId" TEXT,
  "vars" JSONB NOT NULL DEFAULT '{}',
  "status" "OutreachRecipientStatus" NOT NULL DEFAULT 'PENDING',
  "currentStep" INTEGER NOT NULL DEFAULT 0,
  "nextActionAt" TIMESTAMP(3),
  "lastEmailSendId" TEXT,
  "lastCallLogId" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "OutreachRecipient_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "OutreachRecipient_sequenceId_fkey"
    FOREIGN KEY ("sequenceId") REFERENCES "OutreachSequence"("id")
    ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "OutreachRecipient_sequenceId_email_phone_key"
  ON "OutreachRecipient"("sequenceId", "email", "phone");
CREATE INDEX "OutreachRecipient_sequenceId_status_nextActionAt_idx"
  ON "OutreachRecipient"("sequenceId", "status", "nextActionAt");
CREATE INDEX "OutreachRecipient_organizationId_status_idx"
  ON "OutreachRecipient"("organizationId", "status");

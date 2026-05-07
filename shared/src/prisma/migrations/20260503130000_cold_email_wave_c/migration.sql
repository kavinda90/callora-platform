-- Cold Email — Wave C
-- Inbound replies + Gemini-driven classification.

CREATE TYPE "ColdReplyClass" AS ENUM (
  'INTERESTED', 'NOT_INTERESTED', 'OOO', 'UNSUBSCRIBE', 'QUESTION', 'OTHER'
);

CREATE TABLE "ColdReply" (
  "id" TEXT NOT NULL,
  "sequenceId" TEXT NOT NULL,
  "recipientId" TEXT NOT NULL,
  "organizationId" TEXT NOT NULL,
  "sendId" TEXT,
  "fromEmail" TEXT NOT NULL,
  "subject" TEXT NOT NULL,
  "bodyText" TEXT NOT NULL,
  "bodyHtml" TEXT,
  "classification" "ColdReplyClass" NOT NULL DEFAULT 'OTHER',
  "summary" TEXT,
  "taskId" TEXT,
  "dealId" TEXT,
  "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "classifiedAt" TIMESTAMP(3),
  "handled" BOOLEAN NOT NULL DEFAULT false,
  CONSTRAINT "ColdReply_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "ColdReply_sequenceId_classification_idx"
  ON "ColdReply"("sequenceId", "classification");
CREATE INDEX "ColdReply_recipientId_receivedAt_idx"
  ON "ColdReply"("recipientId", "receivedAt");
CREATE INDEX "ColdReply_organizationId_receivedAt_idx"
  ON "ColdReply"("organizationId", "receivedAt");

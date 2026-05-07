-- Wave F2 — Vapi tool-use backing tables.

CREATE TABLE "AvailabilityRule" (
  "id" TEXT NOT NULL,
  "organizationId" TEXT NOT NULL,
  "weekday" INTEGER NOT NULL,
  "startTime" TEXT NOT NULL,
  "endTime" TEXT NOT NULL,
  "slotMinutes" INTEGER NOT NULL DEFAULT 30,
  "minLeadMinutes" INTEGER NOT NULL DEFAULT 60,
  "timezone" TEXT NOT NULL DEFAULT 'America/New_York',
  "active" BOOLEAN NOT NULL DEFAULT true,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "AvailabilityRule_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "AvailabilityRule_organizationId_weekday_idx"
  ON "AvailabilityRule"("organizationId", "weekday");

CREATE TABLE "CalendarBooking" (
  "id" TEXT NOT NULL,
  "organizationId" TEXT NOT NULL,
  "leadId" TEXT,
  "contactId" TEXT,
  "taskId" TEXT,
  "dealId" TEXT,
  "callLogId" TEXT,
  "startAt" TIMESTAMP(3) NOT NULL,
  "endAt" TIMESTAMP(3) NOT NULL,
  "bookedByCallId" TEXT,
  "notes" TEXT,
  "status" TEXT NOT NULL DEFAULT 'CONFIRMED',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "CalendarBooking_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "CalendarBooking_organizationId_startAt_idx"
  ON "CalendarBooking"("organizationId", "startAt");
CREATE INDEX "CalendarBooking_leadId_idx" ON "CalendarBooking"("leadId");

CREATE TABLE "PricingItem" (
  "id" TEXT NOT NULL,
  "organizationId" TEXT NOT NULL,
  "sku" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "description" TEXT,
  "priceCents" INTEGER NOT NULL,
  "currency" TEXT NOT NULL DEFAULT 'USD',
  "tags" TEXT[] DEFAULT ARRAY[]::TEXT[],
  "active" BOOLEAN NOT NULL DEFAULT true,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "PricingItem_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "PricingItem_organizationId_sku_key"
  ON "PricingItem"("organizationId", "sku");
CREATE INDEX "PricingItem_organizationId_active_idx"
  ON "PricingItem"("organizationId", "active");

CREATE TABLE "EscalationRoute" (
  "id" TEXT NOT NULL,
  "organizationId" TEXT NOT NULL,
  "phoneE164" TEXT NOT NULL,
  "label" TEXT,
  "weekdays" INTEGER[] DEFAULT ARRAY[]::INTEGER[],
  "startTime" TEXT,
  "endTime" TEXT,
  "timezone" TEXT NOT NULL DEFAULT 'America/New_York',
  "priority" INTEGER NOT NULL DEFAULT 100,
  "active" BOOLEAN NOT NULL DEFAULT true,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "EscalationRoute_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "EscalationRoute_organizationId_active_priority_idx"
  ON "EscalationRoute"("organizationId", "active", "priority");

CREATE TABLE "CallToolEvent" (
  "id" TEXT NOT NULL,
  "organizationId" TEXT NOT NULL,
  "callLogId" TEXT,
  "vapiCallId" TEXT,
  "toolName" TEXT NOT NULL,
  "argsJson" JSONB,
  "resultJson" JSONB,
  "errorMessage" TEXT,
  "durationMs" INTEGER,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "CallToolEvent_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "CallToolEvent_callLogId_createdAt_idx"
  ON "CallToolEvent"("callLogId", "createdAt");
CREATE INDEX "CallToolEvent_organizationId_toolName_createdAt_idx"
  ON "CallToolEvent"("organizationId", "toolName", "createdAt");

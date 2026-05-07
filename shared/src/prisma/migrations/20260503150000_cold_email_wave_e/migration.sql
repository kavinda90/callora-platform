-- Cold Email — Wave E (final pieces)
-- Per-tenant domain ownership; existing rows stay null = platform pool.

ALTER TABLE "ColdEmailDomain" ADD COLUMN "organizationId" TEXT;
CREATE INDEX "ColdEmailDomain_organizationId_idx"
  ON "ColdEmailDomain"("organizationId");

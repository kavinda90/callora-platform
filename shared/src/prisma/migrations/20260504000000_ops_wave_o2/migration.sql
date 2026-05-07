-- Wave O2 — onboarding checklist + sandbox mode + campaign templates.

ALTER TABLE "Organization"
  ADD COLUMN "sandboxMode"        BOOLEAN NOT NULL DEFAULT TRUE,
  ADD COLUMN "templatesSeededAt"  TIMESTAMP(3),
  ADD COLUMN "obFirstCampaignAt"  TIMESTAMP(3),
  ADD COLUMN "obFirstCallAt"      TIMESTAMP(3),
  ADD COLUMN "obFirstQualifiedAt" TIMESTAMP(3),
  ADD COLUMN "obInvitedTeamAt"    TIMESTAMP(3);

CREATE TABLE "CampaignTemplate" (
  "id"             TEXT PRIMARY KEY,
  "slug"           TEXT NOT NULL UNIQUE,
  "name"           TEXT NOT NULL,
  "description"    TEXT NOT NULL,
  "industry"       TEXT,
  "sampleScript"   TEXT NOT NULL,
  "searchKeywords" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  "searchLocation" TEXT,
  "active"         BOOLEAN NOT NULL DEFAULT TRUE,
  "createdAt"      TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"      TIMESTAMP(3) NOT NULL
);
CREATE INDEX "CampaignTemplate_active_idx" ON "CampaignTemplate"("active");

-- Seed the three starter templates inline so a fresh deploy has them.
INSERT INTO "CampaignTemplate" ("id","slug","name","description","industry","sampleScript","searchKeywords","searchLocation","updatedAt") VALUES
('cmptmpl_local_services','local-services','Local Service Businesses','Find dentists, plumbers, roofers in a city — qualify if they currently advertise on Google.', 'local_services',
'You are Alex from Callora calling local service businesses. Goal: confirm you are talking to the owner or office manager, ask if they currently spend on Google Ads, and book a 15-min discovery call if interested. Keep it under 90 seconds.',
ARRAY['dentist','plumber','roofer','hvac'], 'Austin, TX', CURRENT_TIMESTAMP),

('cmptmpl_saas_outbound','saas-cold-outbound','SaaS Cold Outbound (CMOs)','Cold outreach to mid-market SaaS marketing leaders for a demo.', 'saas',
'You are Alex from Callora reaching out to a marketing leader at a SaaS company. Goal: 30-second value prop, qualify on team size + current outbound stack, book a 20-min demo with our AE. Mention competitor switch stories briefly only if asked.',
ARRAY['saas','marketing software'], NULL, CURRENT_TIMESTAMP),

('cmptmpl_re_investor','real-estate-investor','Real Estate — Cash Buyer Outreach','Reach known cash buyers for a new off-market listing.', 'real_estate',
'You are Alex from Callora calling on behalf of a real estate investor. Goal: confirm the contact is still buying, share the property bullet points, and book a property walk-through. Be respectful, do NOT push if they say they paused buying.',
ARRAY['real estate investor','cash buyer'], NULL, CURRENT_TIMESTAMP);

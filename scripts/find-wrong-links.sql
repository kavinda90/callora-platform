-- CAL-120: rows that link to another customer's row, stored before the check of CAL-103.
-- Reads only, and prints counts, no customer data:
--
--   psql "$DATABASE_URL" -f scripts/find-wrong-links.sql
--
-- The app doesn't show or use such a link. All counts should be 0; if one isn't,
-- decide what to do with those rows before changing them.

SELECT 'Lead.campaignId' AS "link", COUNT(*) AS "wrong" FROM "Lead" x JOIN "Campaign" y ON y."id" = x."campaignId" WHERE y."organizationId" <> x."organizationId"
UNION ALL
SELECT 'Lead.contactId' AS "link", COUNT(*) AS "wrong" FROM "Lead" x JOIN "Contact" y ON y."id" = x."contactId" WHERE y."organizationId" <> x."organizationId"
UNION ALL
SELECT 'Lead.assignedToId' AS "link", COUNT(*) AS "wrong" FROM "Lead" x JOIN "User" y ON y."id" = x."assignedToId" WHERE y."organizationId" <> x."organizationId"
UNION ALL
SELECT 'Deal.contactId' AS "link", COUNT(*) AS "wrong" FROM "Deal" x JOIN "Contact" y ON y."id" = x."contactId" WHERE y."organizationId" <> x."organizationId"
UNION ALL
SELECT 'Deal.assignedToId' AS "link", COUNT(*) AS "wrong" FROM "Deal" x JOIN "User" y ON y."id" = x."assignedToId" WHERE y."organizationId" <> x."organizationId"
UNION ALL
SELECT 'Task.contactId' AS "link", COUNT(*) AS "wrong" FROM "Task" x JOIN "Contact" y ON y."id" = x."contactId" WHERE y."organizationId" <> x."organizationId"
UNION ALL
SELECT 'Task.leadId' AS "link", COUNT(*) AS "wrong" FROM "Task" x JOIN "Lead" y ON y."id" = x."leadId" WHERE y."organizationId" <> x."organizationId"
UNION ALL
SELECT 'Task.assignedToId' AS "link", COUNT(*) AS "wrong" FROM "Task" x JOIN "User" y ON y."id" = x."assignedToId" WHERE y."organizationId" <> x."organizationId"
UNION ALL
SELECT 'Note.contactId' AS "link", COUNT(*) AS "wrong" FROM "Note" x JOIN "Contact" y ON y."id" = x."contactId" WHERE y."organizationId" <> x."organizationId"
UNION ALL
SELECT 'Note.leadId' AS "link", COUNT(*) AS "wrong" FROM "Note" x JOIN "Lead" y ON y."id" = x."leadId" WHERE y."organizationId" <> x."organizationId"
UNION ALL
SELECT 'Note.authorId' AS "link", COUNT(*) AS "wrong" FROM "Note" x JOIN "User" y ON y."id" = x."authorId" WHERE y."organizationId" <> x."organizationId"
UNION ALL
SELECT 'CalendarBooking.contactId' AS "link", COUNT(*) AS "wrong" FROM "CalendarBooking" x JOIN "Contact" y ON y."id" = x."contactId" WHERE y."organizationId" <> x."organizationId"
UNION ALL
SELECT 'CalendarBooking.leadId' AS "link", COUNT(*) AS "wrong" FROM "CalendarBooking" x JOIN "Lead" y ON y."id" = x."leadId" WHERE y."organizationId" <> x."organizationId"
UNION ALL
SELECT 'ColdRecipient.contactId' AS "link", COUNT(*) AS "wrong" FROM "ColdRecipient" x JOIN "Contact" y ON y."id" = x."contactId" WHERE y."organizationId" <> x."organizationId"
UNION ALL
SELECT 'ColdRecipient.leadId' AS "link", COUNT(*) AS "wrong" FROM "ColdRecipient" x JOIN "Lead" y ON y."id" = x."leadId" WHERE y."organizationId" <> x."organizationId"
UNION ALL
SELECT 'OutreachRecipient.contactId' AS "link", COUNT(*) AS "wrong" FROM "OutreachRecipient" x JOIN "Contact" y ON y."id" = x."contactId" WHERE y."organizationId" <> x."organizationId"
UNION ALL
SELECT 'OutreachRecipient.leadId' AS "link", COUNT(*) AS "wrong" FROM "OutreachRecipient" x JOIN "Lead" y ON y."id" = x."leadId" WHERE y."organizationId" <> x."organizationId"
UNION ALL
SELECT 'CoachingDigest.userId' AS "link", COUNT(*) AS "wrong" FROM "CoachingDigest" x JOIN "User" y ON y."id" = x."userId" WHERE y."organizationId" <> x."organizationId"
UNION ALL
SELECT 'EmailCampaignList.listId', COUNT(*) FROM "EmailCampaignList" x JOIN "EmailCampaign" c ON c."id" = x."campaignId" JOIN "EmailRecipientList" l ON l."id" = x."listId" WHERE l."organizationId" <> c."organizationId"
UNION ALL
SELECT 'EmailAutomation.sequence (template)', COUNT(*) FROM "EmailAutomation" a JOIN "EmailTemplate" t ON position(t."id" in a."sequence"::text) > 0 WHERE t."organizationId" <> a."organizationId"
ORDER BY 2 DESC, 1;

/**
 * Deleting an organisation (CAL-070), in three steps:
 *
 *   1. Mark and stop   one transaction. From here the organisation is closed
 *                      everywhere (`gdprDeletedAt`).
 *   2. Cancel          billing-service cancels the Stripe subscription.
 *   3. Erase           one transaction, including the GDPR_DELETE audit row.
 *
 * Every step can be repeated, so the same admin can retry after any failure.
 * Work that was already running can write after the erase, so it is repeated:
 * at once, 15 minutes later, and daily for a month (`eraseRecentlyDeleted`).
 * Opt-outs, consent, each call's time, length and outcome, invoices and logs are
 * kept (D-011, D-033). Step 2 also removes the cards at Stripe; calling-service deletes the
 * calls at Vapi (CAL-121).
 * Every statement is limited to the one organisation; `organizationId` must come
 * from the verified login token.
 */
import crypto from "node:crypto";
import { rawPrisma } from "@callora/shared";

/** The base client, so that soft-deleted rows are erased too. */
type Tx = Omit<
  typeof rawPrisma,
  "$connect" | "$disconnect" | "$on" | "$transaction" | "$use" | "$extends"
>;

// Under Node's 300 s `fetch` limit. A larger organisation rolls back, stays
// stopped, and an operator runs this with a longer limit.
const TRANSACTION_OPTIONS = { timeout: 240_000, maxWait: 5_000 };
const BILLING_TIMEOUT_MS = 20_000;
/** Long enough for a call or a lead search that was already running to finish. */
const LATE_PASS_DELAY_MS = 15 * 60_000;
/** Longer than a call and the repeats of its events take. */
const OPEN_CALL_MS = 24 * 60 * 60_000;

export type DeletionStep = "mark" | "cancel" | "erase";

export class DeletionError extends Error {
  constructor(
    readonly step: DeletionStep,
    readonly reason: unknown
  ) {
    super(`organisation deletion failed at step "${step}"`);
    this.name = "DeletionError";
  }
}

export interface DeletionRequest {
  organizationId: string;
  userId: string;
  reason: string | null;
}

export interface DeletionResult {
  gdprDeletedAt: Date;
  anonymisationHash: string;
}

export async function deleteOrganization(request: DeletionRequest): Promise<DeletionResult> {
  const at = async <T>(step: DeletionStep, run: () => Promise<T>): Promise<T> => {
    try {
      return await run();
    } catch (err) {
      throw new DeletionError(step, err);
    }
  };
  await at("mark", () => markAndStop(request));
  await at("cancel", () => cancelSubscription(request.organizationId));
  const result = await at("erase", () => erase(request));

  // Rows committed while the erase was running, then those from slower work.
  // The delayed pass is lost if the process restarts; the daily job makes up for it.
  await tryEraseLateRows(request.organizationId);
  setTimeout(() => void tryEraseLateRows(request.organizationId), LATE_PASS_DELAY_MS).unref();
  return result;
}

/**
 * Erases again whatever was written after the deletion. Safe to run at any time
 * and as often as wanted: it does nothing unless the organisation is marked and
 * its deletion is on record, and it only writes rows that still hold something.
 * Returns whether it ran.
 */
export async function eraseLateRows(organizationId: string): Promise<boolean> {
  return rawPrisma.$transaction(async (tx: Tx) => {
    await lockOrganization(tx, organizationId);
    const organization = await tx.organization.findUnique({
      where: { id: organizationId },
      select: { gdprDeletedAt: true },
    });
    if (!organization?.gdprDeletedAt || !(await findDeletionRecord(tx, organizationId, organization.gdprDeletedAt))) {
      return false;
    }
    await eraseData(tx, organizationId, new Date());
    return true;
  }, TRANSACTION_OPTIONS);
}

const DAILY_PASS_DAYS = 30;

/**
 * The daily pass (CAL-106), over every organisation whose deletion was completed
 * in the last month. One that fails doesn't stop the others, but fails the job.
 * Billing is asked again too: a card can be saved in a Stripe page that was still
 * open, and a customer can have more cards than fit in one request (CAL-291).
 */
export async function eraseRecentlyDeleted(now = new Date()): Promise<number> {
  const deletions = await rawPrisma.auditLog.findMany({
    where: { action: "GDPR_DELETE", createdAt: { gte: new Date(now.getTime() - DAILY_PASS_DAYS * 86_400_000) } },
    select: { organizationId: true },
    distinct: ["organizationId"],
  });
  let failed = 0;
  for (const { organizationId } of deletions) {
    if (organizationId && !(await tryEraseLateRows(organizationId, { atStripe: true }))) failed++;
  }
  if (failed > 0) throw new Error(`late erase failed for ${failed} of ${deletions.length} deleted organisations`);
  return deletions.length;
}

/** The deletion itself has succeeded by now, so a failed pass doesn't fail it. Returns whether it worked. */
async function tryEraseLateRows(organizationId: string, { atStripe = false } = {}): Promise<boolean> {
  try {
    const deleted = await eraseLateRows(organizationId);
    if (deleted && atStripe) await cancelSubscription(organizationId);
    return true;
  } catch (err) {
    const { name, code } = (err ?? {}) as { name?: unknown; code?: unknown };
    console.error("[crm] GDPR delete: second erase pass failed", { organizationId, name, code });
    return false;
  }
}

/**
 * One deletion at a time per organisation. Not `FOR UPDATE`, which would also
 * block every insert that refers to the organisation, webhooks included.
 */
async function lockOrganization(tx: Tx, organizationId: string): Promise<void> {
  await tx.$executeRaw`SELECT 1 FROM "Organization" WHERE "id" = ${organizationId} FOR NO KEY UPDATE`;
}

function writeAudit(
  tx: Tx,
  { organizationId, userId }: DeletionRequest,
  action: "GDPR_DELETE_REQUESTED" | "GDPR_DELETE",
  metadata: Record<string, string | boolean | null>
) {
  return tx.auditLog.create({
    data: {
      actorType: "TENANT_USER",
      actorId: userId,
      organizationId,
      targetOrganizationId: organizationId,
      action,
      entity: "Organization",
      entityId: organizationId,
      metadata,
    },
  });
}

/** Of this deletion: an older record belongs to one that was called off. */
function findDeletionRecord(tx: Tx, organizationId: string, markedAt: Date) {
  return tx.auditLog.findFirst({
    where: { organizationId, action: "GDPR_DELETE", createdAt: { gte: markedAt } },
    select: { metadata: true },
  });
}

/** Puts everything that sends, calls or delivers on the organisation's behalf in a stopped state. */
async function stopSending(tx: Tx, organizationId: string): Promise<void> {
  await tx.campaign.updateMany({
    where: { organizationId, status: { notIn: ["DRAFT", "COMPLETED", "CANCELLED", "FAILED"] } },
    data: { status: "CANCELLED" },
  });
  await tx.emailCampaign.updateMany({
    where: { organizationId, status: { in: ["SCHEDULED", "SENDING"] } },
    data: { status: "PAUSED" },
  });
  await tx.coldSequence.updateMany({
    where: { organizationId, status: "RUNNING" },
    data: { status: "PAUSED" },
  });
  await tx.outreachSequence.updateMany({
    where: { organizationId, status: "RUNNING" },
    data: { status: "PAUSED" },
  });
  await tx.emailAutomation.updateMany({ where: { organizationId, active: true }, data: { active: false } });
  await tx.emailAutomationRun.updateMany({
    where: { organizationId, status: "RUNNING" },
    data: { status: "CANCELED" },
  });
  await tx.tenantWebhook.updateMany({ where: { organizationId, active: true }, data: { active: false } });
  await tx.dunningState.updateMany({
    where: { organizationId, status: { notIn: ["RESOLVED", "CANCELED"] } },
    data: { status: "CANCELED" },
  });
  // Its webhook then stores no new contacts.
  await tx.ghlConnection.updateMany({ where: { organizationId }, data: { status: "REVOKED" } });
}

async function markAndStop(request: DeletionRequest): Promise<void> {
  const { organizationId, reason } = request;
  await rawPrisma.$transaction(async (tx: Tx) => {
    await lockOrganization(tx, organizationId);
    const marked = await tx.organization.updateMany({
      where: { id: organizationId, gdprDeletedAt: null },
      data: { gdprDeletedAt: new Date() },
    });
    if (marked.count > 0) {
      await writeAudit(tx, request, "GDPR_DELETE_REQUESTED", { reason });
    }
    // Always, so that a retry repeats it.
    await stopSending(tx, organizationId);
  }, TRANSACTION_OPTIONS);
}

/**
 * billing-service owns Stripe and its key. Anything but a confirmed success
 * throws, and nothing is erased. Its response body is never logged or passed on.
 */
async function cancelSubscription(organizationId: string): Promise<void> {
  const baseUrl = process.env.BILLING_SERVICE_URL || "http://billing-service:4006";
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  const token = process.env.INTERNAL_SERVICE_TOKEN;
  if (token) headers["x-internal-token"] = token;

  const response = await fetch(`${baseUrl}/internal/deletion/cancel-subscription`, {
    method: "POST",
    headers,
    body: JSON.stringify({ orgId: organizationId }),
    redirect: "error",
    signal: AbortSignal.timeout(BILLING_TIMEOUT_MS),
  });
  const body: unknown = response.status === 200 ? await response.json() : null;
  if ((body as { cancelled?: unknown } | null)?.cancelled !== true) {
    throw Object.assign(new Error("billing did not confirm the cancellation"), {
      code: `HTTP_${response.status}`,
    });
  }
}

/**
 * Whether an earlier pass already did this user. Both must match: an address
 * can be registered to look erased, but a tenant's password is stored as a
 * bcrypt hash, never as bare hex.
 */
function isErasedUser({ email, password }: { email: string; password: string }): boolean {
  return /^deleted\+[0-9a-f-]{36}@callora\.local$/.test(email) && /^[0-9a-f]{64}$/.test(password);
}

const UNREAD = "inbound.unread:";

/**
 * Everyone who opted out of this customer's emails, before the lists that say so
 * are erased. A reply that nobody has read may be an opt-out too: `UNREAD` and
 * the hash are those of notification-service's lib/unreadReply.ts.
 */
async function keepOptOuts(tx: Tx, organizationId: string, now: Date): Promise<void> {
  await tx.$executeRaw`
    INSERT INTO "EmailSuppression" ("id", "email", "organizationId", "reason", "source", "createdAt")
    SELECT gen_random_uuid()::text, o."email", ${organizationId}, 'UNSUBSCRIBED', 'ORG_DELETED',
           ${now}::timestamptz AT TIME ZONE 'UTC'
      FROM (
        SELECT lower(m."email") AS "email" FROM "EmailRecipientListMember" m
          JOIN "EmailRecipientList" l ON l."id" = m."listId"
         WHERE l."organizationId" = ${organizationId} AND m."unsubscribedAt" IS NOT NULL
        UNION
        SELECT lower("email") FROM "EmailSend"
         WHERE "organizationId" = ${organizationId} AND "unsubscribedAt" IS NOT NULL
        UNION
        SELECT lower("email") FROM "ColdRecipient"
         WHERE "organizationId" = ${organizationId} AND "status" = 'UNSUBSCRIBED'
        UNION
        SELECT lower(r."email") FROM "ColdReply" y
          JOIN "ColdRecipient" r ON r."id" = y."recipientId" AND r."organizationId" = y."organizationId"
         WHERE y."organizationId" = ${organizationId}
           AND (y."classifiedAt" IS NULL OR y."classification" = 'UNSUBSCRIBE')
        UNION
        SELECT lower(r."email") FROM "ColdRecipient" r
          JOIN "ResendWebhookEvent" e
            ON e."type" = ${`${UNREAD}${organizationId}:`} || encode(sha256(convert_to(
                 '[' || to_json(${organizationId}::text) || ',' || to_json(lower(r."email")) || ']', 'UTF8')), 'hex')
         WHERE r."organizationId" = ${organizationId}
           AND (e."processedAt" IS NULL OR e."processedAt" > ${now}::timestamptz AT TIME ZONE 'UTC')
      ) o
    ON CONFLICT ("email", "organizationId") DO UPDATE
      SET "reason" = EXCLUDED."reason", "source" = EXCLUDED."source"
      WHERE "EmailSuppression"."reason" IN ('BOUNCED', 'MANUAL')`;
}

/** Whole tables of the customer's (D-033). A row that refers to another goes first or with it. */
async function eraseContents(tx: Tx, organizationId: string, now: Date): Promise<void> {
  await keepOptOuts(tx, organizationId, now);
  const own = { where: { organizationId } };

  await tx.emailSend.deleteMany(own);
  await tx.emailCampaign.deleteMany(own);
  await tx.emailRecipientList.deleteMany(own);
  await tx.emailTemplate.deleteMany(own);
  await tx.emailAutomationRun.deleteMany(own);
  await tx.emailAutomation.deleteMany(own);
  await tx.coldReply.deleteMany(own);
  await tx.coldSend.deleteMany(own);
  await tx.coldRecipient.deleteMany(own);
  await tx.coldSequence.deleteMany(own);
  await tx.outreachRecipient.deleteMany(own);
  await tx.outreachSequence.deleteMany(own);
  await tx.resendWebhookEvent.deleteMany({ where: { type: { startsWith: `${UNREAD}${organizationId}:` } } });

  await tx.callEmbedding.deleteMany(own);
  await tx.callToolEvent.deleteMany(own);
  await tx.callSignal.deleteMany(own);
  await tx.callScorecard.deleteMany(own);
  await tx.coachingDigest.deleteMany(own);
  await tx.leadIntentEvent.deleteMany(own);
  await tx.promptShadowRun.deleteMany(own);
  await tx.promptTrial.deleteMany(own);
  await tx.promptVariant.deleteMany(own);

  await tx.calendarBooking.deleteMany(own);
  await tx.availabilityRule.deleteMany(own);
  await tx.escalationRoute.deleteMany(own);
  await tx.pricingItem.deleteMany(own);
  await tx.webhookDelivery.deleteMany(own);
  await tx.tenantWebhook.deleteMany(own);

  await tx.task.deleteMany(own);
  await tx.note.deleteMany(own);
  await tx.dealHistory.deleteMany(own);
  await tx.deal.deleteMany(own);
}

/**
 * Everything but the organisation's new name and the record. Repeatable. The
 * lists are in docs/plans/CAL-121-erase-the-rest.md.
 */
async function eraseData(tx: Tx, organizationId: string, now: Date): Promise<void> {
  await stopSending(tx, organizationId);

  // Sign everyone out and make the accounts unusable.
  const users = await tx.user.findMany({
    where: { organizationId },
    select: { id: true, email: true, password: true },
  });
  for (const user of users) {
    if (isErasedUser(user)) continue;
    // Random, so that nobody can register the address first and block the deletion.
    const alias = crypto.randomUUID();
    await tx.user.update({
      where: { id: user.id, organizationId },
      data: {
        name: `DELETED_USER_${alias.slice(0, 8)}`,
        email: `deleted+${alias}@callora.local`,
        password: crypto.randomBytes(32).toString("hex"),
        emailVerified: false,
        verifyToken: null,
        verifyTokenExp: null,
        twoFASecret: null,
        twoFAEnabled: false,
        twoFARecoveryCodes: [],
        ssoProvider: null,
        ssoSubject: null,
        tokenVersion: { increment: 1 },
      },
    });
  }
  await tx.passwordResetToken.deleteMany({ where: { user: { organizationId } } });

  // (phone, organizationId) is unique, so each contact needs its own placeholder.
  // Random, so that no member can store one first and block the deletion.
  // The column holds UTC, and a Date is bound with a zone, so convert it here
  // or the session's time zone decides what is stored.
  await tx.$executeRaw`
    UPDATE "Contact"
       SET "businessName" = '[DELETED]', "phone" = 'deleted:' || gen_random_uuid(),
           "email" = NULL, "address" = NULL, "tags" = '{}', "ghlContactId" = NULL,
           "updatedAt" = ${now}::timestamptz AT TIME ZONE 'UTC'
     WHERE "organizationId" = ${organizationId}
       AND ("phone" !~ '^deleted:[0-9a-f-]{36}$' OR "businessName" <> '[DELETED]'
            OR "email" IS NOT NULL OR "address" IS NOT NULL
            OR cardinality("tags") > 0 OR "ghlContactId" IS NOT NULL)`;

  await tx.lead.updateMany({
    where: {
      organizationId,
      OR: [{ businessName: { not: "[DELETED]" } }, { address: { not: null } }, { notes: { not: null } }],
    },
    data: { businessName: "[DELETED]", address: null, notes: null },
  });
  await tx.$executeRaw`
    UPDATE "Lead"
       SET "enrichmentJson" = NULL, "enrichedAt" = NULL, "interestScore" = 0,
           "score" = NULL, "scoreReason" = NULL, "scoredAt" = NULL,
           "bestCallHourLocal" = NULL, "bestCallDow" = NULL, "industry" = NULL,
           "updatedAt" = ${now}::timestamptz AT TIME ZONE 'UTC'
     WHERE "organizationId" = ${organizationId}
       AND ("enrichmentJson" IS NOT NULL OR "enrichedAt" IS NOT NULL OR "interestScore" <> 0
            OR "score" IS NOT NULL OR "scoreReason" IS NOT NULL OR "scoredAt" IS NOT NULL
            OR "bestCallHourLocal" IS NOT NULL OR "bestCallDow" IS NOT NULL OR "industry" IS NOT NULL)`;
  // The number stays where it is the evidence of a consent or an opt-out.
  await tx.lead.updateMany({
    where: { organizationId, doNotCall: false, consentGiven: false, phone: { not: null } },
    data: { phone: null },
  });
  await tx.callLog.updateMany({
    where: {
      lead: { organizationId },
      // `not` alone would skip the empty ones.
      OR: [
        { transcript: null },
        { transcript: { not: "[REDACTED]" } },
        { summary: null },
        { summary: { not: "[REDACTED]" } },
      ],
    },
    data: { transcript: "[REDACTED]", summary: "[REDACTED]" },
  });

  // The leads, which hold the calls and the consents, refer to their campaign.
  await tx.campaign.updateMany({
    where: { organizationId, OR: [{ name: { not: "[DELETED]" } }, { type: { not: "[DELETED]" } }, { prompt: { not: null } }] },
    data: { name: "[DELETED]", type: "[DELETED]", prompt: null },
  });
  await tx.campaign.updateMany({ where: { organizationId, deletedAt: null }, data: { deletedAt: now } });
  await eraseContents(tx, organizationId, now);

  // Holds the numbers and addresses that were contacted (CAL-081).
  // A call whose outcome isn't known yet keeps its claim for a day, without the
  // number: Vapi's first event finds the call by it, and then it is deleted there (CAL-291).
  const open = { organizationId, channel: "CALL" as const, state: { in: ["CLAIMED" as const, "UNKNOWN" as const] }, claimedAt: { gt: new Date(now.getTime() - OPEN_CALL_MS) } };
  await tx.contactAttempt.deleteMany({ where: { organizationId, NOT: open } });
  // Only those are left. The step key of a demo or outreach call holds the number too.
  await tx.$executeRaw`
    UPDATE "ContactAttempt" SET "destination" = '', "stepKey" = CASE WHEN "campaignId" IS NULL THEN "id" ELSE "stepKey" END
    WHERE "organizationId" = ${organizationId} AND "destination" <> ''`;
  await tx.publicApiKey.deleteMany({ where: { organizationId } });
  await tx.teamInvitation.deleteMany({ where: { organizationId } });
  await tx.ghlSyncEvent.deleteMany({ where: { organizationId } });
  await tx.ghlConnection.deleteMany({ where: { organizationId } });
  await tx.calendarConnection.deleteMany({ where: { organizationId } });
  // Typed in by the customer; Callora bought none of them.
  await tx.localPresenceNumber.deleteMany({ where: { organizationId } });
  await tx.tenantProvisioning.updateMany({
    where: { organizationId, OR: [{ defaultPaymentMethodId: { not: null } }, { failureReason: { not: null } }] },
    data: { defaultPaymentMethodId: null, failureReason: null },
  });

  await tx.subscription.updateMany({
    where: { organizationId, status: { not: "CANCELED" } },
    data: { status: "CANCELED" },
  });
  await tx.organization.updateMany({
    where: {
      id: organizationId,
      OR: [
        { status: { not: "CANCELED" } },
        { aiCallerName: { not: "Alex" } },
        { aiCallerCompany: { not: "" } },
        { aiCallerPhone: { not: "" } },
        { aiSystemPrompt: { not: null } },
        { vapiPhoneNumberId: { not: null } },
        { vapiPhoneNumber: { not: null } },
        { zapierTriggerToken: { not: null } },
      ],
    },
    data: {
      status: "CANCELED",
      aiCallerName: "Alex",
      aiCallerCompany: "",
      aiCallerPhone: "",
      aiSystemPrompt: null,
      vapiPhoneNumberId: null,
      vapiPhoneNumber: null,
      zapierTriggerToken: null,
    },
  });
}

/** Step 3: erase, and record it, in one transaction. */
async function erase(request: DeletionRequest): Promise<DeletionResult> {
  const { organizationId, reason } = request;
  return rawPrisma.$transaction(async (tx: Tx) => {
    await lockOrganization(tx, organizationId);

    const organization = await tx.organization.findUnique({
      where: { id: organizationId },
      select: { gdprDeletedAt: true },
    });
    // An operator can clear the mark to call a deletion off.
    const gdprDeletedAt = organization?.gdprDeletedAt;
    if (!gdprDeletedAt) throw new Error("organisation is not marked for deletion");

    const done = await findDeletionRecord(tx, organizationId, gdprDeletedAt);
    if (done) {
      const { anonymisationHash } = (done.metadata ?? {}) as { anonymisationHash?: unknown };
      return {
        gdprDeletedAt,
        anonymisationHash: typeof anonymisationHash === "string" ? anonymisationHash : "",
      };
    }

    const now = new Date();
    const hash8 = crypto
      .createHash("sha256")
      .update(`${organizationId}-${now.getTime()}`)
      .digest("hex")
      .slice(0, 8);

    await eraseData(tx, organizationId, now);

    const subscription = await tx.subscription.findUnique({
      where: { organizationId },
      select: { stripeSubscriptionId: true },
    });
    await tx.organization.update({
      where: { id: organizationId },
      data: { name: `Deleted Organization ${hash8}` },
    });

    await writeAudit(tx, request, "GDPR_DELETE", {
      reason,
      anonymisationHash: hash8,
      stripeCancelled: Boolean(subscription?.stripeSubscriptionId),
    });

    return { gdprDeletedAt, anonymisationHash: hash8 };
  }, TRANSACTION_OPTIONS);
}

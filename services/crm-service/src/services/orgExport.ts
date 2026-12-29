/**
 * The contents of GET /api/privacy/export, a piece at a time (CAL-070).
 *
 * Rows are read and written one page at a time, so memory use does not grow
 * with the organisation: this process also serves every other customer.
 * `organizationId` must come from the verified login token.
 */
import { CUSTOMER_CALL_FIELDS, prisma } from "@callora/shared";

export const EXPORT_PAGE_SIZE = 250;
/** For rows that carry whole texts: transcripts, emails, payloads. */
export const EXPORT_LARGE_PAGE_SIZE = 50;

type Row = { id: string };
type ReadPage = (organizationId: string, afterId: string) => Promise<Row[]>;

const page = { orderBy: { id: "asc" as const }, take: EXPORT_PAGE_SIZE };
// Read by the shared client's soft-delete extension, and not part of Prisma's
// types: the customer has a right to data we kept around.
const includeDeleted: object = { _includeDeleted: true };

const ENTITIES: Record<string, ReadPage> = {
  users: (organizationId, afterId) =>
    prisma.user.findMany({
      where: { organizationId, id: { gt: afterId } },
      select: {
        id: true,
        email: true,
        name: true,
        role: true,
        emailVerified: true,
        optionalEmailsOffAt: true,
        createdAt: true,
        updatedAt: true,
        deletedAt: true,
      },
      ...page,
      ...includeDeleted,
    }),
  invitations: (organizationId, afterId) =>
    prisma.teamInvitation.findMany({
      where: { organizationId, id: { gt: afterId } },
      // Not the hash of the link.
      select: { id: true, email: true, role: true, invitedById: true, expiresAt: true, createdAt: true },
      ...page,
    }),
  contacts: (organizationId, afterId) =>
    prisma.contact.findMany({ where: { organizationId, id: { gt: afterId } }, ...page, ...includeDeleted }),
  leads: (organizationId, afterId) =>
    prisma.lead.findMany({ where: { organizationId, id: { gt: afterId } }, ...page, ...includeDeleted }),
  deals: (organizationId, afterId) =>
    prisma.deal.findMany({ where: { organizationId, id: { gt: afterId } }, ...page, ...includeDeleted }),
  tasks: (organizationId, afterId) =>
    prisma.task.findMany({ where: { organizationId, id: { gt: afterId } }, ...page, ...includeDeleted }),
  notes: (organizationId, afterId) =>
    prisma.note.findMany({ where: { organizationId, id: { gt: afterId } }, ...page, ...includeDeleted }),
  campaigns: (organizationId, afterId) =>
    prisma.campaign.findMany({ where: { organizationId, id: { gt: afterId } }, ...page, ...includeDeleted }),
  callLogs: (organizationId, afterId) =>
    prisma.callLog.findMany({
      where: { lead: { organizationId }, id: { gt: afterId } },
      ...page,
      take: EXPORT_LARGE_PAGE_SIZE,
      ...includeDeleted,
      select: CUSTOMER_CALL_FIELDS,
    }),
  emailLogs: (organizationId, afterId) =>
    prisma.emailLog.findMany({ where: { organizationId, id: { gt: afterId } }, ...page }),
  contactAttempts: (organizationId, afterId) =>
    prisma.contactAttempt.findMany({ where: { organizationId, id: { gt: afterId } }, ...page }),
  blacklist: (organizationId, afterId) =>
    prisma.blacklist.findMany({ where: { organizationId, id: { gt: afterId } }, ...page, ...includeDeleted }),
};

interface Source {
  model: string;
  /** The relation that holds the organisation, for a model without `organizationId`. */
  via?: string;
  /** Never exported: secrets, what Callora pays, and vendors' own error texts. */
  hide?: string[];
  include?: object;
  large?: boolean;
}

const COST = "monthlyCostCents";
const LOGIN_FIELDS = ["accessToken", "refreshToken"];
const ERROR = "errorMessage";

/** The rest, all read the same way (CAL-121). `tests/export-coverage.test.ts` fails if a kind of data is missing. */
export const SOURCES: Record<string, Source> = {
  dealHistory: { model: "dealHistory" },
  calendarBookings: { model: "calendarBooking", hide: ["syncError"] },
  availabilityRules: { model: "availabilityRule" },
  escalationRoutes: { model: "escalationRoute" },
  pricingItems: { model: "pricingItem" },
  callToolEvents: { model: "callToolEvent", hide: [ERROR], large: true },
  callSignals: { model: "callSignal" },
  callScorecards: { model: "callScorecard" },
  coachingDigests: { model: "coachingDigest", hide: [ERROR] },
  coachingInsights: { model: "coachingInsight", via: "digest" },
  leadIntentEvents: { model: "leadIntentEvent" },
  promptVariants: { model: "promptVariant" },
  promptTrials: { model: "promptTrial" },
  promptShadowRuns: { model: "promptShadowRun", hide: [ERROR] },
  promptShadowResults: { model: "promptShadowResult", via: "shadowRun" },
  emailTemplates: { model: "emailTemplate", large: true },
  emailLists: { model: "emailRecipientList" },
  emailListMembers: { model: "emailRecipientListMember", via: "list" },
  emailCampaigns: { model: "emailCampaign", include: { recipientLists: { select: { listId: true } } }, large: true },
  emailSends: { model: "emailSend", hide: [ERROR] },
  emailAutomations: { model: "emailAutomation", large: true },
  emailAutomationRuns: { model: "emailAutomationRun" },
  coldSequences: { model: "coldSequence" },
  coldSequenceSteps: { model: "coldSequenceStep", via: "sequence", large: true },
  coldRecipients: { model: "coldRecipient", hide: ["unsubToken"] },
  coldSends: { model: "coldSend", hide: [ERROR], large: true },
  coldReplies: { model: "coldReply", large: true },
  coldEmailDomains: { model: "coldEmailDomain", hide: ["notes", "resendDomainId"] },
  coldEmailSenders: { model: "coldEmailSender", via: "domain" },
  outreachSequences: { model: "outreachSequence" },
  outreachSteps: { model: "outreachStep", via: "sequence", large: true },
  outreachRecipients: { model: "outreachRecipient" },
  doNotCall: { model: "dNCEntry" },
  emailSuppressions: { model: "emailSuppression" },
  webhooks: { model: "tenantWebhook", hide: ["secret"] },
  webhookDeliveries: { model: "webhookDelivery", large: true },
  apiKeys: { model: "publicApiKey", hide: ["keyHash"] },
  calendarConnections: { model: "calendarConnection", hide: [...LOGIN_FIELDS, ERROR] },
  ghlConnections: { model: "ghlConnection", hide: [...LOGIN_FIELDS, ERROR] },
  ghlSyncEvents: { model: "ghlSyncEvent", hide: [ERROR], large: true },
  phoneNumbers: { model: "orgVapiNumber", hide: [COST] },
  localNumbers: { model: "localPresenceNumber", hide: [COST] },
  credit: { model: "creditLedger" },
  // `metadata` can hold an operator's own note.
  creditTransactions: { model: "creditTransaction", hide: ["metadata"] },
  spendLimits: { model: "spendCap" },
  overduePayments: { model: "dunningState" },
};

/** A copy of `row` without the fields in `hidden`. */
export function without(row: object, hidden: string[]): object {
  return Object.fromEntries(Object.entries(row).filter(([key]) => !hidden.includes(key)));
}

function readerOf({ model, via, hide = [], include, large }: Source): ReadPage {
  return async (organizationId, afterId) => {
    const table = (prisma as unknown as Record<string, { findMany(args: object): Promise<Row[]> }>)[model];
    const rows = await table.findMany({
      where: { ...(via ? { [via]: { organizationId } } : { organizationId }), id: { gt: afterId } },
      ...page,
      ...(large ? { take: EXPORT_LARGE_PAGE_SIZE } : {}),
      ...(include ? { include } : {}),
    });
    return rows.map((row) => without(row, hide) as Row);
  };
}

for (const [name, source] of Object.entries(SOURCES)) ENTITIES[name] = readerOf(source);

export const EXPORTED_ENTITIES = Object.keys(ENTITIES);

const isLarge = (name: string): boolean => name === "callLogs" || SOURCES[name]?.large === true;

// Each running export holds a page of rows in memory.
const MAX_RUNNING = 3;
const running = new Set<string>();

/** False if this organisation, or this process, already has enough exports running. */
export function startExport(organizationId: string): boolean {
  if (running.has(organizationId) || running.size >= MAX_RUNNING) return false;
  running.add(organizationId);
  return true;
}

export function endExport(organizationId: string): void {
  running.delete(organizationId);
}

/** One JSON object: the fields of `head`, then every entity. */
export async function* exportJson(
  organizationId: string,
  head: Record<string, unknown>
): AsyncGenerator<string> {
  // Without its closing brace. `head` is never empty.
  yield JSON.stringify(head).slice(0, -1);

  for (const [name, readPage] of Object.entries(ENTITIES)) {
    yield `,${JSON.stringify(name)}:{"_entity":${JSON.stringify(name)},"items":[`;
    const pageSize = isLarge(name) ? EXPORT_LARGE_PAGE_SIZE : EXPORT_PAGE_SIZE;
    let count = 0;
    let afterId = "";
    for (;;) {
      const rows = await readPage(organizationId, afterId);
      if (rows.length > 0) {
        yield (count > 0 ? "," : "") + rows.map((row) => JSON.stringify(row)).join(",");
        count += rows.length;
      }
      if (rows.length < pageSize) break;
      afterId = rows[rows.length - 1].id;
    }
    yield `],"_count":${count}}`;
  }
  yield "}";
}

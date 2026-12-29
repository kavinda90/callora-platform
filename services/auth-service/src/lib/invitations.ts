/**
 * Invitations to a team (CAL-259, D-032). Accepting and withdrawing delete the row,
 * and campaign-service's daily job deletes one 30 days after it expired; the audit log
 * has the history.
 *
 * Every change locks the organisation first, as campaign-service does for roles
 * and removals (`services/team.ts`), and then reads everything again.
 */
import crypto from "node:crypto";
import { assertSeatAvailable, isBlocked, ORG_STATE, prisma } from "@callora/shared";
import { takeInvitationBudget } from "./emailBudget.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const VALID_MS = 7 * DAY_MS;
/** Invitation emails of one organisation in a day, resends included. */
const EMAILS_PER_DAY = 20;

type Tx = Pick<typeof prisma, "$queryRaw" | "user" | "organization" | "subscription" | "auditLog" | "teamInvitation">;
export type InvitedRole = "ADMIN" | "MEMBER";
export interface Caller {
  organizationId: string;
  userId: string;
}

/** A refusal the page can explain. Thrown inside the transaction, so nothing of it stays. */
export class InvitationRefused extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = "InvitationRefused";
  }
}

/** The same for an unknown, used, withdrawn, replaced and expired link. */
const invalid = () => new InvitationRefused(400, "INVALID_INVITATION", "This invitation is no longer valid. Ask for a new one.");
/** Without the reason: that is the customer's business. */
const onHold = () =>
  new InvitationRefused(409, "INVITATION_ON_HOLD", "This invitation can't be used right now. Ask the person who invited you.");
export const hasAccount = () =>
  new InvitationRefused(
    409,
    "EMAIL_HAS_ACCOUNT",
    "This address already has a Callora account, and an account belongs to one organisation. Ask to be invited with another address.",
  );

const sha256 = (text: string) => crypto.createHash("sha256").update(text).digest("hex");
const isSeatLimit = (err: unknown) => (err as Error | null)?.name === "SeatLimitExceededError";

const lock = (tx: Tx, organizationId: string) =>
  tx.$queryRaw`SELECT id FROM "Organization" WHERE id = ${organizationId} FOR NO KEY UPDATE`;

async function isClosed(tx: Tx, organizationId: string): Promise<boolean> {
  const org = await tx.organization.findUnique({ where: { id: organizationId }, ...ORG_STATE });
  return !org || isBlocked(org);
}

/** Runs `change` for an admin with a confirmed address, one change at a time per customer. */
function asAdmin<T>({ organizationId, userId }: Caller, change: (tx: Tx, inviterEmail: string) => Promise<T>): Promise<T> {
  return prisma.$transaction(async (tx: Tx) => {
    await lock(tx, organizationId);
    const admin = await tx.user.findFirst({
      where: { id: userId, organizationId, role: "ADMIN" },
      select: { email: true, emailVerified: true },
    });
    if (!admin) throw new InvitationRefused(403, "FORBIDDEN", "Only an admin can do this.");
    if (!admin.emailVerified) throw new InvitationRefused(403, "EMAIL_NOT_VERIFIED", "Please verify your email first.");
    if (await isClosed(tx, organizationId)) {
      throw new InvitationRefused(402, "ACCOUNT_BLOCKED", "Your account is on hold. Open Billing to see why.");
    }
    return change(tx, admin.email);
  });
}

const audit = ({ organizationId, userId }: Caller, action: string, invitationId: string, metadata: Record<string, string | boolean>) => ({
  data: {
    actorType: "TENANT_USER" as const,
    actorId: userId,
    organizationId,
    targetOrganizationId: organizationId,
    action,
    entity: "TeamInvitation",
    entityId: invitationId,
    // Without the address: every member reads this log.
    metadata,
  },
});

/** Members, open invitations other than `besides`, and one more must fit the plan. */
async function assertPlace(tx: Tx, organizationId: string, besides?: string): Promise<void> {
  // `assertSeatAvailable` lets an organisation without a subscription pass.
  if (!(await tx.subscription.findUnique({ where: { organizationId }, select: { id: true } }))) {
    throw new InvitationRefused(402, "NO_PLAN", "Choose a plan before you invite people.");
  }
  const reserved = await tx.teamInvitation.count({
    where: { organizationId, expiresAt: { gt: new Date() }, ...(besides && { id: { not: besides } }) },
  });
  try {
    await assertSeatAvailable(organizationId, tx, reserved);
  } catch (err) {
    if (!isSeatLimit(err)) throw err;
    const { current, limit } = err as unknown as { current: number; limit: number };
    throw new InvitationRefused(
      402,
      "seat_limit_exceeded",
      `Your plan is for ${limit === 1 ? "one person" : `${limit} people`}, and open invitations count too. Remove someone, withdraw an invitation or choose a larger plan.`,
      { current, limit },
    );
  }
}

/** The last checks before an email goes out. */
async function takeEmail(tx: Tx, organizationId: string, email: string): Promise<void> {
  const sent = await tx.auditLog.count({
    where: { organizationId, action: "TEAM_INVITATION_SENT", createdAt: { gt: new Date(Date.now() - DAY_MS) } },
  });
  if (sent >= EMAILS_PER_DAY) {
    throw new InvitationRefused(429, "INVITATION_LIMIT", `You can send ${EMAILS_PER_DAY} invitation emails a day. Try again tomorrow.`);
  }
  if (!takeInvitationBudget(email)) {
    throw new InvitationRefused(429, "MAILBOX_LIMIT", "We can't send more invitations to this address today. Try again tomorrow.");
  }
}

const SHOWN = { id: true, email: true, role: true, expiresAt: true } as const;
export interface Sent {
  invitation: { id: string; email: string; role: string; expiresAt: Date };
  inviterEmail: string;
  /** Only for the link in the email: never return or log it. */
  token: string;
}

const newLink = () => {
  const token = crypto.randomBytes(32).toString("hex");
  return { token, row: { tokenHash: sha256(token), expiresAt: new Date(Date.now() + VALID_MS) } };
};

export function invite(caller: Caller, email: string, role: InvitedRole): Promise<Sent> {
  const { organizationId, userId } = caller;
  return asAdmin(caller, async (tx, inviterEmail) => {
    // An older account may be stored with capitals. Only this organisation's own
    // people: an account elsewhere must not show in the answer.
    const members = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM "User" WHERE "organizationId" = ${organizationId} AND lower(email) = ${email} AND "deletedAt" IS NULL LIMIT 1`;
    if (members.length > 0) throw new InvitationRefused(409, "ALREADY_MEMBER", "This person is already on your team.");
    await tx.teamInvitation.deleteMany({ where: { organizationId, email, expiresAt: { lte: new Date() } } });
    if (await tx.teamInvitation.findFirst({ where: { organizationId, email }, select: { id: true } })) {
      throw new InvitationRefused(409, "ALREADY_INVITED", "This person already has an open invitation. You can send it again.");
    }
    await assertPlace(tx, organizationId);
    await takeEmail(tx, organizationId, email);

    const { token, row } = newLink();
    const invitation = await tx.teamInvitation.create({
      data: { ...row, organizationId, email, role, invitedById: userId },
      select: SHOWN,
    });
    await tx.organization.updateMany({ where: { id: organizationId, obInvitedTeamAt: null }, data: { obInvitedTeamAt: new Date() } });
    await tx.auditLog.create(audit(caller, "TEAM_INVITATION_SENT", invitation.id, { role, resent: false }));
    return { invitation, inviterEmail, token };
  });
}

/** A new link for seven days; the old one stops. It now belongs to the admin who sent it. */
export function resend(caller: Caller, id: string): Promise<Sent> {
  const { organizationId, userId } = caller;
  return asAdmin(caller, async (tx, inviterEmail) => {
    const old = await tx.teamInvitation.findFirst({ where: { id, organizationId }, select: SHOWN });
    if (!old) throw new InvitationRefused(404, "NOT_FOUND", "This invitation is gone. Reload the page.");
    await assertPlace(tx, organizationId, old.id);
    await takeEmail(tx, organizationId, old.email);
    const { token, row } = newLink();
    await tx.teamInvitation.updateMany({ where: { id: old.id, organizationId }, data: { ...row, invitedById: userId } });
    await tx.auditLog.create(audit(caller, "TEAM_INVITATION_SENT", old.id, { role: old.role, resent: true }));
    return { invitation: { ...old, expiresAt: row.expiresAt }, inviterEmail, token };
  });
}

export function withdraw(caller: Caller, id: string): Promise<void> {
  const { organizationId } = caller;
  return asAdmin(caller, async (tx) => {
    const { count } = await tx.teamInvitation.deleteMany({ where: { id, organizationId } });
    if (count === 0) throw new InvitationRefused(404, "NOT_FOUND", "This invitation is gone. Reload the page.");
    await tx.auditLog.create(audit(caller, "TEAM_INVITATION_WITHDRAWN", id, {}));
  });
}

export async function listInvitations(organizationId: string) {
  const [invitations, members, subscription] = await Promise.all([
    prisma.teamInvitation.findMany({ where: { organizationId }, select: SHOWN, orderBy: { createdAt: "asc" } }),
    prisma.user.count({ where: { organizationId } }),
    prisma.subscription.findUnique({ where: { organizationId }, select: { plan: { select: { seatLimit: true } } } }),
  ]);
  const now = new Date();
  return {
    invitations: invitations.map((i: Sent["invitation"]) => ({ ...i, expired: i.expiresAt <= now })),
    members,
    // Null: no limit. Without a plan nobody can be invited.
    limit: subscription ? subscription.plan.seatLimit : members,
  };
}

/** The invitation of a link that still works, or a refusal. */
async function open(token: unknown) {
  if (typeof token !== "string" || !/^[0-9a-f]{64}$/.test(token)) throw invalid();
  const row = await prisma.teamInvitation.findFirst({
    where: { tokenHash: sha256(token), expiresAt: { gt: new Date() } },
    select: { ...SHOWN, organizationId: true, organization: { select: { name: true } } },
  });
  if (!row) throw invalid();
  return row;
}

/** What could still refuse the person, read again under the lock when they accept. */
async function assertUsable(tx: Tx, { organizationId, email }: { organizationId: string; email: string }): Promise<void> {
  if (await isClosed(tx, organizationId)) throw onHold();
  if (!(await tx.subscription.findUnique({ where: { organizationId }, select: { id: true } }))) throw onHold();
  try {
    await assertSeatAvailable(organizationId, tx);
  } catch (err) {
    throw isSeatLimit(err) ? onHold() : err;
  }
  const taken = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM "User" WHERE lower(email) = ${email} LIMIT 1`;
  if (taken.length > 0) throw hasAccount();
}

export async function previewInvitation(token: unknown) {
  const row = await open(token);
  await assertUsable(prisma, row);
  return { email: row.email, role: row.role, organizationName: row.organization.name };
}

/** `hash` runs only for a link that works, so a stranger can't make us do that work. */
export async function acceptInvitation(token: unknown, name: string, hash: () => Promise<string>): Promise<void> {
  const row = await open(token);
  await assertUsable(prisma, row);
  const password = await hash();
  const { id, organizationId, email, role } = row;
  await prisma.$transaction(async (tx: Tx) => {
    await lock(tx, organizationId);
    // One use: of several requests at once, the first deletes it. A refusal below brings it back.
    const { count } = await tx.teamInvitation.deleteMany({
      where: { id, organizationId, tokenHash: sha256(token as string), expiresAt: { gt: new Date() } },
    });
    if (count !== 1) throw invalid();
    await assertUsable(tx, row);
    // The link came by email, so the address is theirs.
    const user = await tx.user.create({
      data: { email, name, password, role, organizationId, emailVerified: true },
      select: { id: true },
    });
    await tx.auditLog.create(audit({ organizationId, userId: user.id }, "TEAM_INVITATION_ACCEPTED", id, { role }));
  });
}

/**
 * Changing someone's role and removing them from the team (CAL-021, CAL-077, CAL-259).
 *
 * Both lock the organisation first, so that of two admins who remove each other
 * one stays, and both read the caller again under that lock.
 */
import crypto from "node:crypto";
import { customerAudit, prisma } from "@callora/shared";

type Tx = Pick<
  typeof prisma,
  | "$queryRaw" | "user" | "publicApiKey" | "organization" | "auditLog" | "teamInvitation"
  | "passwordResetToken" | "task" | "deal" | "lead" | "contact"
>;
export interface TeamRequest {
  organizationId: string;
  callerId: string;
  userId: string;
  /** Set if one of our operators is signed in as the caller. */
  impersonatedBy?: string;
}
export interface TeamAnswer {
  status: number;
  body: object;
}
interface Member {
  id: string;
  name: string | null;
  email: string;
  role: string;
}

const FORBIDDEN: TeamAnswer = { status: 403, body: { error: "Forbidden" } };
const NOT_FOUND: TeamAnswer = { status: 404, body: { error: "User not found" } };
/** Stages in which a deal is finished. */
const FINISHED = ["WON", "LOST"];

/** Runs `change` for an admin on a member of the same team, one change at a time per customer. */
function changeMember(
  { organizationId, callerId, userId }: TeamRequest,
  change: (tx: Tx, member: Member) => Promise<TeamAnswer>,
): Promise<TeamAnswer> {
  return prisma.$transaction(async (tx: Tx) => {
    await tx.$queryRaw`SELECT id FROM "Organization" WHERE id = ${organizationId} FOR NO KEY UPDATE`;
    const caller = await tx.user.findFirst({ where: { id: callerId, organizationId, role: "ADMIN" }, select: { id: true } });
    if (!caller) return FORBIDDEN;
    const member = await tx.user.findFirst({ where: { id: userId, organizationId } });
    return member ? change(tx, member) : NOT_FOUND;
  });
}

/**
 * Ends what works without signing in, so would outlast the role (CAL-077). On
 * promotion too: a key left from an earlier time as admin must not revive.
 */
async function revokeAccess(tx: Tx, organizationId: string, userId: string, losesAdmin: boolean) {
  const keys = await tx.publicApiKey.updateMany({
    where: { organizationId, createdById: userId, revokedAt: null },
    data: { revokedAt: new Date() },
  });
  if (!losesAdmin) return { apiKeysRevoked: keys.count, zapierTokenRemoved: false, invitationsWithdrawn: 0 };
  // A new token is made when an admin next asks for the Zapier address.
  const zapier = await tx.organization.updateMany({
    where: { id: organizationId, zapierTriggerToken: { not: null } },
    data: { zapierTriggerToken: null },
  });
  const invitations = await tx.teamInvitation.deleteMany({ where: { organizationId, invitedById: userId } });
  return { apiKeysRevoked: keys.count, zapierTokenRemoved: zapier.count > 0, invitationsWithdrawn: invitations.count };
}

const audit = ({ organizationId, callerId, userId, impersonatedBy }: TeamRequest, action: string, metadata: Record<string, string | number | boolean>) => ({
  data: {
    target: userId,
    ...customerAudit({ organizationId, userId: callerId, ...(impersonatedBy !== undefined && { impersonatedBy }) }, metadata),
    action,
    entity: "User",
    entityId: userId,
  },
});

export function changeRole(request: TeamRequest, role: "ADMIN" | "MEMBER" | "VIEWER"): Promise<TeamAnswer> {
  const { organizationId } = request;
  return changeMember(request, async (tx, member) => {
    // No change: don't revoke the user's sessions for nothing.
    if (member.role === role) {
      return { status: 200, body: { id: member.id, name: member.name, email: member.email, role: member.role } };
    }
    const losesAdmin = member.role === "ADMIN";
    if (losesAdmin && (await tx.user.count({ where: { organizationId, role: "ADMIN" } })) <= 1) {
      return { status: 400, body: { error: "Cannot demote the last admin" } };
    }
    // Role checks across services trust the `role` claim in the JWT (valid for 7 days),
    // so a role change must revoke the user's existing tokens. Bumping tokenVersion makes
    // every requireAuth reject them; the user signs in again with the new role. (CAL-021)
    const user = await tx.user.update({
      where: { id: member.id },
      data: { role, tokenVersion: { increment: 1 } },
      select: { id: true, name: true, email: true, role: true },
    });
    const revoked = await revokeAccess(tx, organizationId, member.id, losesAdmin);
    await tx.auditLog.create(audit(request, "TEAM_ROLE_CHANGED", { from: member.role, to: role, ...revoked }));
    return { status: 200, body: user };
  });
}

/**
 * The row stays, with the name, as the author of notes and history. Everything
 * that signs in is replaced, and the address is free for a new account.
 */
export async function removeMember(request: TeamRequest): Promise<TeamAnswer> {
  const { organizationId, callerId } = request;
  // So the caller always remains, and with them an admin.
  if (request.userId === callerId) return { status: 400, body: { error: "Ask another admin to remove you." } };

  return changeMember(request, async (tx, member) => {
    await tx.user.update({
      where: { id: member.id },
      data: {
        deletedAt: new Date(),
        role: "VIEWER",
        tokenVersion: { increment: 1 },
        emailVerified: false,
        // Not "deleted+": that marks a row whose name is erased as well (orgDeletion.ts).
        email: `removed+${crypto.randomUUID()}@callora.local`,
        password: crypto.randomBytes(32).toString("hex"),
        verifyToken: null,
        verifyTokenExp: null,
        twoFASecret: null,
        twoFAEnabled: false,
        twoFARecoveryCodes: [],
        ssoProvider: null,
        ssoSubject: null,
      },
    });
    await tx.passwordResetToken.deleteMany({ where: { userId: member.id } });
    const revoked = await revokeAccess(tx, organizationId, member.id, member.role === "ADMIN");

    // Open work goes to the admin; what is finished keeps its history (D-032).
    const theirs = { organizationId, deletedAt: null };
    const assigned = { where: { ...theirs, assignedToId: member.id }, data: { assignedToId: callerId } };
    const open = { stage: { notIn: FINISHED } };
    const tasks = await tx.task.updateMany({ ...assigned, where: { ...assigned.where, completed: false } });
    const deals = await tx.deal.updateMany({ ...assigned, where: { ...assigned.where, ...open } });
    await tx.deal.updateMany({ where: { ...theirs, ...open, ownerId: member.id }, data: { ownerId: callerId } });
    const leads = await tx.lead.updateMany(assigned);
    const contacts = await tx.contact.updateMany({ where: { ...theirs, ownerId: member.id }, data: { ownerId: callerId } });

    const moved = { tasks: tasks.count, deals: deals.count, leads: leads.count, contacts: contacts.count };
    await tx.auditLog.create(audit(request, "TEAM_MEMBER_REMOVED", { role: member.role, ...revoked, ...moved }));
    return { status: 200, body: { success: true, moved } };
  });
}

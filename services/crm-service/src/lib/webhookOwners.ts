/**
 * CAL-254: who set up each webhook, from the customer's audit log. A webhook keeps
 * sending after the person who chose its address has left or is no longer an admin,
 * so the list says so.
 */
import { prisma } from "@callora/shared";

export type SetUpBy =
  | { kind: "person"; name: string; admin: boolean }
  /** One of our operators, signed in as the customer. */
  | { kind: "callora" }
  /** `old`: an admin has left since. Whoever had the Zapier address then can have added it. */
  | { kind: "zapier"; old: boolean };

/** The audit action of a webhook that was added with the customer's Zapier address. */
export const ZAPIER_CREATE = "WEBHOOK_ZAPIER_CREATE";

interface AuditRow {
  entityId: string | null;
  action: string;
  actorId: string;
  metadata: unknown;
  createdAt: Date;
}
interface Person {
  id: string;
  name: string | null;
  email: string;
  role: string;
  deletedAt: Date | null;
}
/** An admin who loses access takes the Zapier address with them, so it is replaced (campaign-service, team.ts). */
async function zapierReplacedAt(organizationId: string): Promise<Date | null> {
  const changes: { metadata: unknown; createdAt: Date }[] = await prisma.auditLog.findMany({
    where: { organizationId, action: { in: ["TEAM_ROLE_CHANGED", "TEAM_MEMBER_REMOVED"] } },
    orderBy: { createdAt: "desc" },
    select: { metadata: true, createdAt: true },
  });
  const last = changes.find((row) => (row.metadata as { zapierTokenRemoved?: unknown } | null)?.zapierTokenRemoved === true);
  return last?.createdAt ?? null;
}

type Details = { byOperator?: unknown; diff?: { url?: unknown } } | null;

/** By webhook id: whoever last chose the address. Left out if there is no record. */
export async function whoSetUp(organizationId: string, webhookIds: string[]): Promise<Map<string, SetUpBy>> {
  const result = new Map<string, SetUpBy>();
  if (!webhookIds.length) return result;
  const rows: AuditRow[] = await prisma.auditLog.findMany({
    where: {
      organizationId,
      entity: "TenantWebhook",
      entityId: { in: webhookIds },
      action: { in: ["WEBHOOK_CREATE", "WEBHOOK_UPDATE", ZAPIER_CREATE] },
    },
    orderBy: { createdAt: "asc" },
    select: { entityId: true, action: true, actorId: true, metadata: true, createdAt: true },
  });
  // Switching one on or off doesn't change where it sends.
  const last = new Map<string, AuditRow>();
  for (const row of rows) {
    if (row.entityId && (row.action !== "WEBHOOK_UPDATE" || (row.metadata as Details)?.diff?.url)) last.set(row.entityId, row);
  }

  // Someone who was removed keeps their row (CAL-259).
  const includeDeleted: object = { _includeDeleted: true };
  const people: Person[] = await prisma.user.findMany({
    where: { organizationId, id: { in: [...new Set([...last.values()].map((row) => row.actorId))] } },
    select: { id: true, name: true, email: true, role: true, deletedAt: true },
    ...includeDeleted,
  });
  const byId = new Map(people.map((person) => [person.id, person]));

  const replacedAt = [...last.values()].some((row) => row.action === ZAPIER_CREATE) ? await zapierReplacedAt(organizationId) : null;
  for (const [webhookId, row] of last) {
    if (row.action === ZAPIER_CREATE) result.set(webhookId, { kind: "zapier", old: !!replacedAt && row.createdAt <= replacedAt });
    else if ((row.metadata as Details)?.byOperator === true) result.set(webhookId, { kind: "callora" });
    else {
      const person = byId.get(row.actorId);
      // The address of someone who was removed is replaced with a made-up one.
      const name = person?.name || (person && !person.deletedAt ? person.email : "Someone who has left");
      result.set(webhookId, { kind: "person", name, admin: !!person && !person.deletedAt && person.role === "ADMIN" });
    }
  }
  return result;
}

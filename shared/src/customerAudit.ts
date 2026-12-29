/**
 * Who made a change, for a row in the customer's own audit log (CAL-274, CAL-276).
 *
 * An operator who is signed in as the customer acts under the customer's user.
 * `byOperator` says so on the customer's page. Which operator it was is in `target`,
 * for us only: the customer's route and export don't return that column.
 */
export function customerAudit(user: { userId: string; organizationId: string }, details: Record<string, unknown> = {}) {
  const asOperator = "impersonatedBy" in user;
  const metadata = { ...details, ...(asOperator && { byOperator: true }) };
  return {
    actorType: "TENANT_USER" as const,
    actorId: user.userId,
    organizationId: user.organizationId,
    targetOrganizationId: user.organizationId,
    ...(Object.keys(metadata).length > 0 && { metadata: metadata as Record<string, never> }),
    ...(asOperator && { target: `operator:${String(user.impersonatedBy)}` }),
  };
}

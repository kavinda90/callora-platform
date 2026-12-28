/**
 * What an email's status may become (CAL-044). Events arrive in any order, so a
 * status only moves to the right: a late `delivered` never hides a bounce.
 */
export const COLD_SEND_ORDER = ["DELIVERED", "OPENED", "CLICKED", "BOUNCED", "COMPLAINED"] as const;
export const EMAIL_SEND_ORDER = ["DELIVERED", "OPENED", "CLICKED", "UNSUBSCRIBED", "BOUNCED", "COMPLAINED"] as const;

/**
 * A `where` for the rows whose status may still become `next`. Not a QUEUED one, which
 * the send workers still have to settle, nor an UNKNOWN one: that person stays held,
 * and the sequence page says why by this status.
 */
export function mayBecome<S extends string>(order: readonly S[], next: S): { status: { notIn: (S | "QUEUED" | "UNKNOWN")[] } } {
  return { status: { notIn: ["QUEUED", "UNKNOWN", ...order.slice(order.indexOf(next))] } };
}

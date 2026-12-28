/**
 * What an email's status may become (CAL-044). Events arrive in any order, so a
 * status only moves to the right: a late `delivered` never hides a bounce.
 */
export const COLD_SEND_ORDER = ["DELIVERED", "OPENED", "CLICKED", "BOUNCED", "COMPLAINED"] as const;
export const EMAIL_SEND_ORDER = ["DELIVERED", "OPENED", "CLICKED", "UNSUBSCRIBED", "BOUNCED", "COMPLAINED"] as const;

/**
 * A `where` for the rows whose status may still become `next`. Not a QUEUED one: the
 * pixel can load before the worker has saved that the email went out, and that save
 * looks for QUEUED.
 */
export function mayBecome<S extends string>(order: readonly S[], next: S): { status: { notIn: (S | "QUEUED")[] } } {
  return { status: { notIn: ["QUEUED", ...order.slice(order.indexOf(next))] } };
}

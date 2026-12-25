/**
 * Classifies a Resend `email.bounced` event by `data.bounce.type` (D-005).
 * Only a permanent bounce has any effect. A missing or unknown type is not
 * treated as permanent: a wrong suppression can't be undone by the tenant.
 */
export type BounceClass =
  | { kind: "permanent" }
  | { kind: "temporary" }
  // `value` is set only when it is safe to log: 1 to 32 letters.
  | { kind: "unrecognised"; problem: "missing" | "unknown"; value?: string };

const TEMPORARY = ["transient", "temporary", "undetermined"];
const LOGGABLE = /^[A-Za-z]{1,32}$/;

/** `data` is the event's data object. */
export function classifyBounce(data: Record<string, unknown>): BounceClass {
  const bounce = data.bounce;
  if (typeof bounce !== "object" || bounce === null || Array.isArray(bounce)) {
    return { kind: "unrecognised", problem: "missing" };
  }

  const type = "type" in bounce ? bounce.type : undefined;
  if (type === undefined || type === null) return { kind: "unrecognised", problem: "missing" };
  if (typeof type !== "string") return { kind: "unrecognised", problem: "unknown" };

  const lower = type.toLowerCase();
  if (lower === "permanent") return { kind: "permanent" };
  if (TEMPORARY.includes(lower)) return { kind: "temporary" };
  return LOGGABLE.test(type)
    ? { kind: "unrecognised", problem: "unknown", value: type }
    : { kind: "unrecognised", problem: "unknown" };
}
